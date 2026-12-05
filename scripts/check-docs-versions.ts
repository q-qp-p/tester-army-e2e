/**
 * Fails when a docs page names a version of an e2e package that was never
 * released and is not the next release.
 *
 * Every "<package> <version>" in a page's prose, such as the marker
 * "Available from `e2e` 0.27.0." on an API that hasn't shipped yet, must name
 * a package under `packages/` and a version its `CHANGELOG.md` or
 * `package.json` lists, or the pending changesets will release
 * (`docs-versions.ts` says why).
 *
 * Usage: `node scripts/check-docs-versions.ts`, part of `pnpm docs:check`.
 * Exits 1 listing every bad version with its page and line.
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { parseChangesetFile } from '@changesets/parse';
import { pages } from './docs-pages.ts';
import { changelogVersions, mentionProblem, nextVersions, versionMentions } from './docs-versions.ts';
import { REPO_ROOT, publicPackages } from './public-packages.ts';

const DOCS = join(REPO_ROOT, 'docs');
const CHANGESETS = join(REPO_ROOT, '.changeset');

const released = new Map<string, Set<string>>();
const versions = new Map<string, string>();
for (const { path, manifest } of publicPackages()) {
  const changelog = join(dirname(path), 'CHANGELOG.md');
  const listed = existsSync(changelog) ? changelogVersions(readFileSync(changelog, 'utf8')) : new Set<string>();
  if (manifest.version !== undefined) {
    listed.add(manifest.version);
    versions.set(manifest.name, manifest.version);
  }
  released.set(manifest.name, listed);
}

const config = JSON.parse(readFileSync(join(CHANGESETS, 'config.json'), 'utf8')) as { fixed?: string[][] };
const changesets = readdirSync(CHANGESETS)
  .filter((file) => file.endsWith('.md') && file !== 'README.md')
  .map((file) => parseChangesetFile(readFileSync(join(CHANGESETS, file), 'utf8')));
const next = nextVersions(changesets, versions, config.fixed);

const problems: string[] = [];
let count = 0;
for (const path of pages(DOCS)) {
  const file = relative(REPO_ROOT, path).split(sep).join('/');
  for (const mention of versionMentions(readFileSync(path, 'utf8'))) {
    count += 1;
    const problem = mentionProblem(mention, released, next);
    if (problem !== undefined) problems.push(`${file}:${mention.line}: ${problem}`);
  }
}

if (problems.length > 0) {
  process.stderr.write(
    `${problems.join('\n')}\n\nMark an unreleased API with the version the next release ships. See authoring-docs, "Unreleased APIs".\n`,
  );
  process.exitCode = 1;
} else {
  process.stdout.write(`docs versions: ${count} package versions named, each released or the next release\n`);
}
