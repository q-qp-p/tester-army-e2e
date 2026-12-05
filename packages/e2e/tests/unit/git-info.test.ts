import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { detectGit, redactGit } from '../../src/internal/git-info.ts';
import { initRepo, runGit } from '../helpers/git-repo.ts';

const SHA = 'a'.repeat(40);
const outside = mkdtempSync(path.join(os.tmpdir(), 'e2e-git-'));

afterAll(() => rmSync(outside, { recursive: true, force: true }));

describe('detectGit', () => {
  it('reads the commit and branch of a git checkout over CI, says whether it is dirty, and names no branch on a detached HEAD', async () => {
    const repo = mkdtempSync(path.join(os.tmpdir(), 'e2e-git-repo-'));
    try {
      const commit = initRepo(repo);
      runGit(repo, 'switch', '--quiet', '-c', 'feature');
      expect(await detectGit(repo, { GITHUB_SHA: SHA, GITHUB_REF_NAME: 'main' })).toEqual({ commit, branch: 'feature', dirty: false });
      writeFileSync(path.join(repo, 'file.txt'), 'two\n');
      expect(await detectGit(repo, {})).toEqual({ commit, branch: 'feature', dirty: true });
      runGit(repo, 'switch', '--quiet', '--detach');
      expect(await detectGit(repo, {})).toEqual({ commit, dirty: true });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('falls back to the CI variables outside git', async () => {
    expect(await detectGit(outside, { GITHUB_SHA: SHA, GITHUB_REF_NAME: 'main' })).toEqual({
      commit: SHA,
      branch: 'main',
    });
    // A pull request run names the head branch, not the merge ref.
    expect(
      await detectGit(outside, { GITHUB_SHA: SHA, GITHUB_HEAD_REF: 'feature', GITHUB_REF_NAME: '12/merge' }),
    ).toEqual({ commit: SHA, branch: 'feature' });
  });

  it('accepts only complete SHA-1 or SHA-256 IDs in CI provenance', async () => {
    for (const length of [40, 64]) {
      expect(await detectGit(outside, { GITHUB_SHA: 'a'.repeat(length) })).toMatchObject({
        commit: 'a'.repeat(length),
      });
    }
    for (const length of [39, 41, 60, 63, 65]) {
      expect(await detectGit(outside, { GITHUB_SHA: 'a'.repeat(length) })).toBeUndefined();
    }
  });

  it('records nothing when neither git nor CI knows the commit', async () => {
    expect(await detectGit(outside, {})).toBeUndefined();
    expect(await detectGit(outside, { GITHUB_SHA: 'not-a-sha' })).toBeUndefined();
  });
});

describe('redactGit', () => {
  it('redacts the branch name and leaves the commit', () => {
    const redact = (text: string): string => text.replaceAll('k3y', '[redacted]');
    expect(redactGit({ commit: SHA, branch: 'fix/k3y', dirty: false }, redact)).toEqual({ commit: SHA, branch: 'fix/[redacted]', dirty: false });
    expect(redactGit({ commit: SHA }, redact)).toEqual({ commit: SHA });
    expect(redactGit(undefined, redact)).toBeUndefined();
  });
});
