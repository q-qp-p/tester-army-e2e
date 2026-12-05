import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseChangesetFile } from '@changesets/parse';
import { changelogVersions, mentionProblem, nextVersions, versionMentions } from './docs-versions.ts';

/** A pending changeset with these bumps. */
function changeset(releases: Record<string, string>): ReturnType<typeof parseChangesetFile> {
  const lines = Object.entries(releases).map(([name, type]) => `'${name}': ${type}`);
  return parseChangesetFile(`---\n${lines.join('\n')}\n---\n\nA change.\n`);
}

describe('versionMentions', () => {
  it('finds a package and its version in prose, wrapped across lines too, at the line of the package', () => {
    const page = '#### `targets`\n\nAvailable from `e2e` 0.27.0.\n\nNeeds `@e2e-dev/web`\n0.17.3 or later.';
    assert.deepEqual(versionMentions(page), [
      { name: 'e2e', version: '0.27.0', line: 3 },
      { name: '@e2e-dev/web', version: '0.17.3', line: 5 },
    ]);
  });

  it('keeps a version without its patch, so the check can ask for the full one', () => {
    assert.deepEqual(versionMentions('Available from `e2e` 0.27.'), [{ name: 'e2e', version: '0.27', line: 1 }]);
  });

  it('finds a package written without backticks, but not inside a longer name or path', () => {
    const page = 'Moved from e2e 0.24.0 and @e2e-dev/web 0.16.1.\nSee my-e2e 1.2.3 and docs/e2e 1.0.0.';
    assert.deepEqual(versionMentions(page), [
      { name: 'e2e', version: '0.24.0', line: 1 },
      { name: '@e2e-dev/web', version: '0.16.1', line: 1 },
    ]);
  });

  it('reads a bare number after a package as no version, in a sentence or a numbered list', () => {
    assert.deepEqual(versionMentions('Run `e2e` 3 times.\n\n1. Install `e2e`\n2. Run `npx e2e init`.'), []);
  });

  it('leaves out code blocks and other packages', () => {
    const page = '```bash\nnpm install `e2e` 0.1.0\n```\nUses `ai` 7.0.1 and `e2e` alone.';
    assert.deepEqual(versionMentions(page), []);
  });
});

describe('changelogVersions', () => {
  it('reads every release heading and nothing under it', () => {
    const changelog = '# e2e\n\n## 0.26.1\n\n### Patch Changes\n\n- Fix 0.25.0 output.\n\n## 0.26.0\n';
    assert.deepEqual([...changelogVersions(changelog)], ['0.26.1', '0.26.0']);
  });
});

describe('nextVersions', () => {
  const versions = new Map([
    ['e2e', '0.26.1'],
    ['@e2e-dev/core', '0.26.1'],
    ['@e2e-dev/web', '0.17.2'],
    ['@e2e-dev/github', '0.4.7'],
  ]);
  const fixed = [['e2e', '@e2e-dev/core']];

  it('applies the largest bump a pending changeset declares', () => {
    const next = nextVersions([changeset({ '@e2e-dev/web': 'patch' }), changeset({ '@e2e-dev/web': 'minor' })], versions);
    assert.equal(next.get('@e2e-dev/web'), '0.18.0');
  });

  it('moves a fixed group together, by its largest bump', () => {
    const next = nextVersions([changeset({ e2e: 'patch' }), changeset({ '@e2e-dev/core': 'minor' })], versions, fixed);
    assert.equal(next.get('e2e'), '0.27.0');
    assert.equal(next.get('@e2e-dev/core'), '0.27.0');
  });

  it('leaves out a package no changeset bumps', () => {
    const next = nextVersions([changeset({ e2e: 'patch' }), changeset({ '@e2e-dev/github': 'none' })], versions, fixed);
    assert.equal(next.get('@e2e-dev/core'), '0.26.2');
    assert.equal(next.has('@e2e-dev/web'), false);
    assert.equal(next.has('@e2e-dev/github'), false);
  });
});

describe('mentionProblem', () => {
  const released = new Map([['e2e', new Set(['0.26.0', '0.26.1'])]]);
  const next = new Map([['e2e', '0.27.0']]);
  const problem = (name: string, version: string) => mentionProblem({ name, version, line: 1 }, released, next);

  it('accepts a released version and the next release', () => {
    assert.equal(problem('e2e', '0.26.0'), undefined);
    assert.equal(problem('e2e', '0.27.0'), undefined);
  });

  it('refuses a version a pending minor skips, and names the next release', () => {
    assert.match(problem('e2e', '0.26.2') ?? '', /never released and is not the next release \(the next release is 0\.27\.0/);
  });

  it('refuses a prerelease of the next release, reading the whole version', () => {
    const [mention] = versionMentions('Available from `e2e` 0.27.0-rc.999.');
    assert.equal(mention?.version, '0.27.0-rc.999');
    assert.match(mentionProblem(mention ?? { name: '', version: '', line: 0 }, released, next) ?? '', /0\.27\.0-rc\.999 was never released/);
  });

  it('refuses a version without its patch, and a package that does not publish', () => {
    assert.match(problem('e2e', '0.27') ?? '', /not a full version/);
    assert.match(problem('@e2e-dev/integrations', '0.1.0') ?? '', /not a package that publishes/);
  });

  it('says when no release is pending', () => {
    assert.match(mentionProblem({ name: 'e2e', version: '0.27.0', line: 1 }, released, new Map()) ?? '', /no release is pending/);
  });
});
