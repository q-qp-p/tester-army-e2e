import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { web } from '@e2e-dev/web';
import { list } from 'e2e/runner';
import { describe, expect, it } from 'vitest';
import { decisionFilter } from '../src/index.ts';
import { changedRepo, scriptedJudge, type ChangedRepo } from './filter-helpers.ts';

function linkE2E(repo: ChangedRepo): void {
  mkdirSync(path.join(repo.root, 'node_modules'));
  symlinkSync(fileURLToPath(new URL('../node_modules/e2e', import.meta.url)), path.join(repo.root, 'node_modules', 'e2e'));
  writeFileSync(path.join(repo.root, '.git', 'info', 'exclude'), 'node_modules\n');
}

describe('decisionFilter through e2e/runner', () => {
  it('leaves out the tests it rates unlikely, so the runner accepts its scores along with its exclusions', async () => {
    const repo = changedRepo(
      {
        'tests/cart.e2e.ts': "import { test } from 'e2e';\ntest('adds an item', async () => {});\n",
        'tests/login.e2e.ts': "import { test } from 'e2e';\ntest('signs in', async () => {});\n",
        'src/cart.ts': 'export const total = 1;\n',
      },
      { 'src/cart.ts': 'export const total = 2;\n' },
    );
    linkE2E(repo);
    const { model } = scriptedJudge((text) => (text.includes('signs in') ? 0.05 : 0.9));
    const { pairs } = await list({
      cwd: repo.root,
      changedSince: repo.base,
      env: { ...process.env, CI: '', GITHUB_ACTIONS: '' },
      config: { targets: [{ engine: web({ app: { url: 'http://127.0.0.1:9' } }) }], filters: [decisionFilter({ model })] },
    });
    expect(pairs.map((pair) => [pair.title, pair.disposition, pair.filter])).toEqual([
      ['adds an item', 'run', undefined],
      ['signs in', 'filtered', 'decision'],
    ]);
  });

  it('sends a diff with the configured secret in it masked', async () => {
    const secret = 'deploy-key-83910';
    const source = (retries: number) => `export const key = '${secret}';\nexport const retries = ${retries};\n`;
    const repo = changedRepo(
      { 'tests/login.e2e.ts': "import { test } from 'e2e';\ntest('signs in', async () => {});\n", 'src/deploy.ts': source(1) },
      { 'src/deploy.ts': source(2) },
    );
    linkE2E(repo);
    const { model, requests } = scriptedJudge(() => 0.9);
    await list({
      cwd: repo.root,
      changedSince: repo.base,
      env: { ...process.env, CI: '', GITHUB_ACTIONS: '' },
      config: {
        targets: [{ engine: web({ app: { url: 'http://127.0.0.1:9' } }) }],
        secrets: { deployKey: secret },
        filters: [decisionFilter({ model })],
      },
    });
    expect(requests).toHaveLength(1);
    const state = requests[0]?.state as { diff: string };
    expect(state.diff).toContain(" export const key = '<secret:deployKey>';\n-export const retries = 1;\n+export const retries = 2;\n");
    expect(JSON.stringify(requests)).not.toContain(secret);
  });
});
