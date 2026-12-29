import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { reportRun, type ReportDeps } from '../../src/reporter.ts';
import { actionsEnv, fakeGitHub, json, readEvent } from './fake-github.ts';
import { attempt, finished, report, result } from './fixtures.ts';

const posted = json(201, { id: 5, html_url: 'https://github.com/octo/app/pull/41#issuecomment-5' });
const uploaded = json(201, { id: 90, number: 7, type: 'embedded_html' });
const script = { 'GET *': () => json(200, []), 'POST *': () => posted.clone(), 'PUT *': () => uploaded.clone() };

function deps(
  env: NodeJS.ProcessEnv,
  fetchImpl?: typeof fetch,
  gitDirs: readonly string[] = ['/work/.git'],
  files: Readonly<Record<string, string>> = {},
) {
  const written: Record<string, string> = {};
  const gh = fakeGitHub(script);
  return {
    deps: {
      fetch: fetchImpl ?? gh.fetch,
      env,
      exists: (file: string) => gitDirs.includes(file),
      readFile: async (file: string) => {
        if (Object.hasOwn(files, file)) return files[file]!;
        return readEvent(file);
      },
      appendFile: async (file: string, text: string) => {
        if (file === '/readonly.md') throw new Error('EACCES: permission denied');
        written[file] = (written[file] ?? '') + text;
      },
    } satisfies ReportDeps,
    written,
    calls: gh.calls,
  };
}

const signal = new AbortController().signal;
const failedRun = finished(
  report({
    status: 'failed',
    results: [
      result({
        title: 'checkout',
        file: 'tests/shop flows/cart.e2e.ts',
        line: 9,
        status: 'failed',
        attempts: [attempt({ status: 'failed', error: { code: 'ASSERTION_FAILED', message: 'no cart' }, artifacts: ['screenshot'] })],
      }),
    ],
  }),
);
const html = '<!doctype html><html><body>e2e report</body></html>';
const htmlRenderer = () => ({ format: 'html' as const, body: html });
const prShaEnv = { ...actionsEnv, GITHUB_TOKEN: 'ghs', GITHUB_EVENT_PATH: '/event/pr-sha.json' };
const postedBody = (calls: { method: string; body: unknown }[]): string =>
  (calls.find((call) => call.method === 'POST')?.body as { body: string } | undefined)?.body ?? '';

describe('reportRun', () => {
  it('posts nothing off GitHub Actions', async () => {
    const d = deps({ CI: '1', GITLAB_CI: 'true' });
    await expect(reportRun(failedRun, signal, {}, d.deps)).resolves.toEqual([
      { label: 'GitHub', text: 'not posted: not running on GitHub Actions' },
    ]);
    expect(d.calls).toHaveLength(0);
    expect(d.written).toEqual({});
  });

  it('writes the job summary and posts one comment with the marker, encoded source links, and the run link', async () => {
    const d = deps({ ...actionsEnv, GITHUB_TOKEN: 'ghs' });
    await expect(reportRun(failedRun, signal, {}, d.deps)).resolves.toEqual([
      { label: 'GitHub', text: 'https://github.com/octo/app/pull/41#issuecomment-5' },
    ]);
    const summary = d.written['/summary.md'];
    expect(summary).toContain('### 🔴 e2e: 1 failed');
    expect(summary).not.toContain('<!-- e2e-github');
    expect(summary).not.toContain('debugging#flaky-tests');
    expect(d.calls.map((call) => `${call.method} ${new URL(call.url).pathname}`)).toEqual([
      'GET /user',
      'GET /repos/octo/app/issues/41/comments',
      'POST /repos/octo/app/issues/41/comments',
    ]);
    const body = postedBody(d.calls);
    expect(body.startsWith('<!-- e2e-github project=dev.example.shop workflow=e2e job=test -->\n')).toBe(true);
    expect(body).toContain('[tests/shop flows/cart.e2e.ts:9](https://github.com/octo/app/blob/head-sha/tests/shop%20flows/cart.e2e.ts#L9)');
    expect(body).toContain('Evidence: [screenshot](https://github.com/octo/app/actions/runs/99#artifacts)');
    expect(body).toContain('[run artifacts](https://github.com/octo/app/actions/runs/99#artifacts)');
  });

  it('links sources under the project path inside the checkout, and at the root when the project is the checkout', async () => {
    const nested = deps({ ...actionsEnv, GITHUB_TOKEN: 'ghs', GITHUB_WORKSPACE: '/work' });
    await reportRun(failedRun, signal, {}, nested.deps);
    expect(postedBody(nested.calls)).toContain('(https://github.com/octo/app/blob/head-sha/app/tests/shop%20flows/cart.e2e.ts#L9)');
    const checkedOutBelow = deps({ ...actionsEnv, GITHUB_TOKEN: 'ghs', GITHUB_WORKSPACE: '/work' }, undefined, ['/work/app/.git']);
    await reportRun(failedRun, signal, {}, checkedOutBelow.deps);
    expect(postedBody(checkedOutBelow.calls)).toContain('(https://github.com/octo/app/blob/head-sha/tests/shop%20flows/cart.e2e.ts#L9)');
    const bare = deps({ ...actionsEnv, GITHUB_TOKEN: 'ghs', GITHUB_WORKSPACE: '/work' }, undefined, []);
    await reportRun(failedRun, signal, {}, bare.deps);
    expect(postedBody(bare.calls)).toContain('(https://github.com/octo/app/blob/head-sha/app/tests/shop%20flows/cart.e2e.ts#L9)');
    const root = deps({ ...actionsEnv, GITHUB_TOKEN: 'ghs', GITHUB_WORKSPACE: '/work/app' });
    await reportRun(failedRun, signal, {}, root.deps);
    expect(postedBody(root.calls)).toContain('(https://github.com/octo/app/blob/head-sha/tests/shop%20flows/cart.e2e.ts#L9)');
    const outside = deps({ ...actionsEnv, GITHUB_TOKEN: 'ghs', GITHUB_WORKSPACE: '/elsewhere' });
    await reportRun(failedRun, signal, {}, outside.deps);
    expect(postedBody(outside.calls)).toContain('(https://github.com/octo/app/blob/head-sha/tests/shop%20flows/cart.e2e.ts#L9)');
    const dotted = deps({ ...actionsEnv, GITHUB_TOKEN: 'ghs', GITHUB_WORKSPACE: '/work' });
    await reportRun({ ...failedRun, projectRoot: '/work/..app' }, signal, {}, dotted.deps);
    expect(postedBody(dotted.calls)).toContain('(https://github.com/octo/app/blob/head-sha/..app/tests/shop%20flows/cart.e2e.ts#L9)');
  });

  it('folds a --last-failed rerun into the run it selected from, in the comment and in the artifact renderer', async () => {
    const d = deps(prShaEnv);
    const failedAttempt = attempt({ status: 'failed', error: { code: 'ASSERTION_FAILED', message: 'no cart' } });
    const firstPass = report({
      status: 'failed',
      results: [
        result({ title: 'steady', status: 'passed', attempts: [attempt()] }),
        result({ title: 'recovers', status: 'failed', attempts: [failedAttempt] }),
      ],
    });
    const rerun = report({
      results: [
        result({ title: 'steady', status: 'skipped', selected: false, skip: { cause: 'filtered', reason: 'did not fail in the last run' } }),
        result({ title: 'recovers', status: 'passed', attempts: [attempt()] }),
      ],
    });
    let seenStatuses: string[] = [];
    await reportRun(
      finished(rerun, firstPass),
      signal,
      {
        artifact: (folded) => {
          seenStatuses = folded.report.run.results.map((r) => `${r.titlePath[0]}:${r.status}`);
          return { format: 'html', body: html };
        },
      },
      d.deps,
    );
    expect(postedBody(d.calls)).toContain('### 🟢 e2e: 1 flaky, 1 passed');
    expect(postedBody(d.calls)).not.toContain('debugging#flaky-tests');
    expect(d.written['/summary.md']).toContain(
      '1 test marked flaky. Reproduce locally with `e2e run --repeat-each 5`, or see [debugging flaky tests](https://e2e.com/docs/debugging#flaky-tests).',
    );
    expect(seenStatuses).toEqual(['steady:passed', 'recovers:flaky']);
  });

  it('keeps a test run and an exploration in one job as two comments, each updated in place', async () => {
    const explored = report({ status: 'passed' });
    explored.run.explore = { goal: 'Explore checkout', budgets: { maxSteps: 8, timeoutMs: 600_000 }, ended: 'finished', steps: [], findings: [] };
    const comments: { id: number; body: string; user: { login: string; type: string } }[] = [];
    const gh = fakeGitHub({
      'GET /repos/octo/app/issues/41/comments': () => json(200, comments),
      'POST /repos/octo/app/issues/41/comments': (call) => {
        const comment = { id: comments.length + 1, body: (call.body as { body: string }).body, user: { login: 'github-actions[bot]', type: 'Bot' } };
        comments.push(comment);
        return json(201, { ...comment, html_url: `https://github.com/octo/app/pull/41#issuecomment-${comment.id}` });
      },
      'PATCH *': (call) => {
        const comment = comments.find((entry) => call.url.endsWith(`/comments/${entry.id}`))!;
        comment.body = (call.body as { body: string }).body;
        return json(200, { ...comment, html_url: `https://github.com/octo/app/pull/41#issuecomment-${comment.id}` });
      },
    });
    const shared = { ...deps({ ...actionsEnv, GITHUB_TOKEN: 'ghs' }).deps, fetch: gh.fetch };
    for (const pass of [1, 2]) {
      await reportRun(failedRun, signal, {}, shared);
      await reportRun(finished(explored), signal, {}, shared);
      expect(comments, `pass ${pass}`).toHaveLength(2);
    }
    expect(comments[0]!.body.startsWith('<!-- e2e-github project=dev.example.shop workflow=e2e job=test -->\n### 🔴 e2e: 1 failed')).toBe(true);
    expect(comments[1]!.body.startsWith('<!-- e2e-github project=dev.example.shop workflow=e2e job=test kind=explore -->\n### 🟢 e2e explore: ')).toBe(true);
    expect(gh.calls.filter((call) => call.method === 'POST').map((call) => new URL(call.url).pathname)).toEqual([
      '/repos/octo/app/issues/41/comments',
      '/repos/octo/app/issues/41/comments',
    ]);
  });

  it('adds the key to the marker, encoded, so matrix replicas keep their own comments', async () => {
    const d = deps({ ...actionsEnv, GITHUB_TOKEN: 'ghs' });
    await reportRun(failedRun, signal, { key: 'firefox --> 2' }, d.deps);
    expect(postedBody(d.calls).startsWith('<!-- e2e-github project=dev.example.shop workflow=e2e job=test key=firefox%20--%3E%202 -->\n')).toBe(true);
    const blank = deps({ ...actionsEnv, GITHUB_TOKEN: 'ghs' });
    await reportRun(failedRun, signal, { key: '' }, blank.deps);
    expect(postedBody(blank.calls).startsWith('<!-- e2e-github project=dev.example.shop workflow=e2e job=test -->\n')).toBe(true);
    const fits = deps({ ...actionsEnv, GITHUB_TOKEN: 'ghs' });
    await reportRun(failedRun, signal, { key: 'k'.repeat(200) }, fits.deps);
    expect(postedBody(fits.calls).startsWith(`<!-- e2e-github project=dev.example.shop workflow=e2e job=test key=${'k'.repeat(200)} -->\n`)).toBe(true);
    const long = deps({ ...actionsEnv, GITHUB_TOKEN: 'ghs' });
    await reportRun(failedRun, signal, { key: 'k'.repeat(5_000) }, long.deps);
    expect(postedBody(long.calls).startsWith(`<!-- e2e-github project=dev.example.shop workflow=e2e job=test key=${'k'.repeat(183)}#622b8b1d5094d382 -->\n`)).toBe(true);
    const emoji = deps({ ...actionsEnv, GITHUB_TOKEN: 'ghs', GITHUB_WORKFLOW: '💥'.repeat(300), GITHUB_JOB: 'ü'.repeat(300) });
    await reportRun(failedRun, signal, { key: '💥'.repeat(300) }, emoji.deps);
    const marker = /^<!-- e2e-github [^\n]* -->/.exec(postedBody(emoji.calls))?.[0] ?? '';
    expect(marker.length).toBeGreaterThan(0);
    expect(marker.length).toBeLessThanOrEqual(1_024);
    expect(marker).toMatch(/ key=(?:%[0-9A-F]{2})+#[0-9a-f]{16} -->$/);
  });

  it('keeps two long keys that share their first 200 characters on their own comments', async () => {
    const markers: string[] = [];
    for (const key of [`android-${'x'.repeat(200)}-A`, `android-${'x'.repeat(200)}-B`]) {
      const d = deps({ ...actionsEnv, GITHUB_TOKEN: 'ghs' });
      await reportRun(failedRun, signal, { key }, d.deps);
      markers.push(postedBody(d.calls).split('\n', 1)[0] ?? '');
    }
    expect(markers[0]).toMatch(/^<!-- e2e-github .* key=android-x+#[0-9a-f]{16} -->$/);
    expect(markers[0]).not.toBe(markers[1]);
  });

  it('skips the comment when the run, a --last-failed rerun, or every merged shard was interrupted, and posts when only some shards were', async () => {
    const skippedRow = [{ label: 'GitHub', text: 'not posted: run was interrupted; written to the job summary' }];
    const interrupted = result({ title: 'stopped', status: 'interrupted', attempts: [attempt({ status: 'interrupted' })] });
    const failed = result({ title: 'checkout', status: 'failed', attempts: [attempt({ status: 'failed', error: { code: 'ASSERTION_FAILED', message: 'no cart' } })] });

    const plain = deps({ ...actionsEnv, GITHUB_TOKEN: 'ghs' });
    await expect(
      reportRun(finished(report({ status: 'interrupted', results: [result({ title: 'ran', status: 'passed', attempts: [attempt()] }), interrupted] })), signal, {}, plain.deps),
    ).resolves.toEqual(skippedRow);
    expect(plain.calls).toHaveLength(0);
    expect(plain.written['/summary.md']).toContain('### ⏹️ e2e: 1 interrupted, 1 passed');

    const rerun = deps({ ...actionsEnv, GITHUB_TOKEN: 'ghs' });
    const interruptedRerun = report({ status: 'interrupted', results: [result({ title: 'checkout', status: 'interrupted', attempts: [attempt({ status: 'interrupted' })] })] });
    await expect(reportRun(finished(interruptedRerun, report({ status: 'failed', results: [failed] })), signal, {}, rerun.deps)).resolves.toEqual(skippedRow);
    expect(rerun.calls).toHaveLength(0);

    const shard = (index: number, status: 'failed' | 'interrupted') => ({
      index,
      id: `run-${index}`,
      status,
      exitCode: status === 'failed' ? (1 as const) : (130 as const),
      projectDigest: 'a',
    });
    const partial = report({ status: 'interrupted', results: [failed, interrupted] });
    partial.run.merge = { shardDurationMs: 2_000, shards: [shard(1, 'failed'), shard(2, 'interrupted')] };
    const postedPartial = deps({ ...actionsEnv, GITHUB_TOKEN: 'ghs' });
    await expect(reportRun(finished(partial), signal, {}, postedPartial.deps)).resolves.toEqual([
      { label: 'GitHub', text: 'https://github.com/octo/app/pull/41#issuecomment-5' },
    ]);
    expect(postedBody(postedPartial.calls)).toContain('### 🔴 e2e: 1 failed, 1 interrupted');

    const allCancelled = report({ status: 'interrupted', results: [interrupted] });
    allCancelled.run.merge = { shardDurationMs: 1_000, shards: [shard(1, 'interrupted'), shard(2, 'interrupted')] };
    const skippedAll = deps({ ...actionsEnv, GITHUB_TOKEN: 'ghs' });
    await expect(reportRun(finished(allCancelled), signal, {}, skippedAll.deps)).resolves.toEqual(skippedRow);
    expect(skippedAll.calls).toHaveLength(0);
  });

  it.each([
    ['a push', { GITHUB_EVENT_NAME: 'push', GITHUB_EVENT_PATH: '/event/push.json', GITHUB_REF: 'refs/heads/main' }, 'push is not a pull request'],
    ['an issue_comment on a plain issue', { GITHUB_EVENT_NAME: 'issue_comment', GITHUB_EVENT_PATH: '/event/issue.json' }, 'issue_comment is not a pull request'],
  ])('on %s it writes the summary only, uploads no artifact, and says so', async (_name, env, reason) => {
    const d = deps({ ...actionsEnv, GITHUB_TOKEN: 'ghs', ...env });
    await expect(reportRun(failedRun, signal, { artifact: htmlRenderer }, d.deps)).resolves.toEqual([
      { label: 'GitHub', text: `not posted: ${reason}; written to the job summary` },
    ]);
    expect(d.calls).toHaveLength(0);
    expect(d.written['/summary.md']).toContain('### 🔴 e2e');
  });

  it('without a token it names the line to add to the step, and drops the summary clause when there is no summary file', async () => {
    const d = deps({ ...actionsEnv });
    await expect(reportRun(failedRun, signal, {}, d.deps)).resolves.toEqual([
      { label: 'GitHub', text: "not posted: set GITHUB_TOKEN in the step's env (GITHUB_TOKEN: ${{ github.token }}); written to the job summary" },
    ]);
    const { GITHUB_STEP_SUMMARY: _, ...noSummary } = actionsEnv;
    const bare = deps(noSummary);
    await expect(reportRun(failedRun, signal, {}, bare.deps)).resolves.toEqual([
      { label: 'GitHub', text: "not posted: set GITHUB_TOKEN in the step's env (GITHUB_TOKEN: ${{ github.token }})" },
    ]);
    expect(bare.written).toEqual({});
  });

  it('a summary that cannot be written is its own row and does not stop the comment', async () => {
    const d = deps({ ...actionsEnv, GITHUB_TOKEN: 'ghs', GITHUB_STEP_SUMMARY: '/readonly.md' });
    await expect(reportRun(failedRun, signal, {}, d.deps)).resolves.toEqual([
      { label: 'GitHub', text: 'https://github.com/octo/app/pull/41#issuecomment-5' },
      { label: 'GitHub', text: 'job summary not written: EACCES: permission denied' },
    ]);
  });

  it('lets a GitHub failure surface as the one error the runner prints, after the summary is written', async () => {
    const forbidden = fakeGitHub({ 'GET *': () => json(403, {}) });
    const d = deps({ ...actionsEnv, GITHUB_TOKEN: 'ghs' }, forbidden.fetch);
    await expect(reportRun(failedRun, signal, {}, d.deps)).rejects.toThrow('the token cannot comment on octo/app#41');
    expect(d.written['/summary.md']).toContain('### 🔴 e2e');
  });

  describe('pull request artifacts', () => {

    it('publishes an HTML artifact from a renderer alongside the comment, with lowercase commit_oid', async () => {
      const d = deps(prShaEnv);
      await expect(reportRun(failedRun, signal, { artifact: htmlRenderer }, d.deps)).resolves.toEqual([
        { label: 'GitHub', text: 'https://github.com/octo/app/pull/41#issuecomment-5' },
        { label: 'GitHub artifact', text: 'https://github.com/octo/app/pull/41/artifacts/7' },
      ]);
      const put = d.calls.find((call) => call.method === 'PUT');
      expect(put).toBeDefined();
      expect(new URL(put!.url).pathname).toBe('/repos/octo/app/pulls/41/artifacts/e2e%20report%20test');
      expect(put!.body).toEqual({
        type: 'embedded_html',
        body: html,
        commit_oid: '0123456789abcdef0123456789abcdef01234567',
      });
    });

    it('publishes the built-in markdown report as a generic artifact under its own default name', async () => {
      const d = deps(prShaEnv);
      await expect(reportRun(failedRun, signal, { artifact: 'markdown' }, d.deps)).resolves.toEqual([
        { label: 'GitHub', text: 'https://github.com/octo/app/pull/41#issuecomment-5' },
        { label: 'GitHub artifact', text: 'https://github.com/octo/app/pull/41/artifacts/7' },
      ]);
      const put = d.calls.find((call) => call.method === 'PUT');
      expect(new URL(put!.url).pathname).toBe('/repos/octo/app/pulls/41/artifacts/e2e%20summary%20test');
      expect(put!.body).toMatchObject({
        type: 'generic',
        commit_oid: '0123456789abcdef0123456789abcdef01234567',
      });
      expect((put!.body as { body: string }).body).toContain('### 🔴 e2e: 1 failed');
    });

    it('supports explicit names from the renderer or from { report, name } (which wins)', async () => {
      const namedRenderer = () => ({ format: 'html' as const, body: html, name: 'Visual Diff' });
      const fromRenderer = deps(prShaEnv);
      await reportRun(failedRun, signal, { artifact: namedRenderer }, fromRenderer.deps);
      expect(new URL(fromRenderer.calls.find((c) => c.method === 'PUT')!.url).pathname).toBe(
        '/repos/octo/app/pulls/41/artifacts/Visual%20Diff',
      );

      const overridden = deps(prShaEnv);
      await reportRun(failedRun, signal, { artifact: { report: namedRenderer, name: 'Checkout E2E' } }, overridden.deps);
      expect(new URL(overridden.calls.find((c) => c.method === 'PUT')!.url).pathname).toBe(
        '/repos/octo/app/pulls/41/artifacts/Checkout%20E2E',
      );
    });

    it('supports comment: false for artifact-only or summary-only runs', async () => {
      const artifactOnly = deps(prShaEnv);
      await expect(reportRun(failedRun, signal, { comment: false, artifact: htmlRenderer }, artifactOnly.deps)).resolves.toEqual([
        { label: 'GitHub artifact', text: 'https://github.com/octo/app/pull/41/artifacts/7' },
      ]);
      expect(artifactOnly.calls.map((c) => c.method)).toEqual(['PUT']);
      expect(artifactOnly.written['/summary.md']).toContain('### 🔴 e2e: 1 failed');

      const summaryOnly = deps(prShaEnv);
      await expect(reportRun(failedRun, signal, { comment: false }, summaryOnly.deps)).resolves.toEqual([
        { label: 'GitHub', text: 'written to the job summary' },
      ]);
      expect(summaryOnly.calls).toHaveLength(0);
    });

    it('keeps different jobs, matrix keys, special/long keys, and e2e explore runs on distinct valid names', async () => {
      const webJob = deps({ ...prShaEnv, GITHUB_JOB: 'web' });
      const mobileJob = deps({ ...prShaEnv, GITHUB_JOB: 'mobile' });
      const e2eJob = deps({ ...prShaEnv, GITHUB_JOB: 'e2e' });
      await reportRun(failedRun, signal, { artifact: htmlRenderer }, webJob.deps);
      await reportRun(failedRun, signal, { artifact: htmlRenderer }, mobileJob.deps);
      await reportRun(failedRun, signal, { artifact: htmlRenderer }, e2eJob.deps);
      const putName = (calls: typeof webJob.calls) =>
        decodeURIComponent(new URL(calls.find((c) => c.method === 'PUT')!.url).pathname.split('/').at(-1)!);
      expect(putName(webJob.calls)).toBe('e2e report web');
      expect(putName(mobileJob.calls)).toBe('e2e report mobile');
      expect(putName(e2eJob.calls)).toBe('e2e report');

      const matrix = deps(prShaEnv);
      await reportRun(failedRun, signal, { key: 'chromium', artifact: htmlRenderer }, matrix.deps);
      expect(putName(matrix.calls)).toBe('e2e report chromium');

      const explored = report({ status: 'passed' });
      explored.run.explore = { goal: 'Explore checkout', budgets: { maxSteps: 8, timeoutMs: 600_000 }, ended: 'finished', steps: [], findings: [] };
      const exploreDeps = deps(prShaEnv);
      await reportRun(finished(explored), signal, { key: 'chromium', artifact: htmlRenderer }, exploreDeps.deps);
      expect(putName(exploreDeps.calls)).toBe('e2e explore report chromium');

      const names: string[] = [];
      for (const key of ['firefox --> 2', 'firefox < 2', '💥'.repeat(30), `android-${'x'.repeat(250)}-A`, `android-${'x'.repeat(250)}-B`]) {
        const d = deps(prShaEnv);
        await reportRun(failedRun, signal, { key, artifact: htmlRenderer }, d.deps);
        const name = putName(d.calls);
        expect([...name].length).toBeLessThanOrEqual(231);
        expect(name).toMatch(/^[\p{L}\p{N}]\p{M}*(?:[ ._-]*[\p{L}\p{N}]\p{M}*)*$/u);
        names.push(name);
      }
      expect(new Set(names).size).toBe(names.length);
    });

    it('omits commit_oid on issue_comment and refs/pull/N/merge fallback so the wrong SHA is never attached', async () => {
      const commentEvent = deps({
        ...actionsEnv,
        GITHUB_TOKEN: 'ghs',
        GITHUB_EVENT_NAME: 'issue_comment',
        GITHUB_EVENT_PATH: '/event/comment.json',
      });
      await reportRun(failedRun, signal, { artifact: htmlRenderer }, commentEvent.deps);
      expect(commentEvent.calls.find((c) => c.method === 'PUT')!.body).toEqual({ type: 'embedded_html', body: html });

      const mergeFallback = deps({
        ...actionsEnv,
        GITHUB_TOKEN: 'ghs',
        GITHUB_SHA: 'b'.repeat(40),
        GITHUB_REF: 'refs/pull/41/merge',
        GITHUB_EVENT_PATH: '/event/missing.json',
      });
      await reportRun(failedRun, signal, { artifact: htmlRenderer }, mergeFallback.deps);
      expect(mergeFallback.calls.find((c) => c.method === 'PUT')!.body).toEqual({ type: 'embedded_html', body: html });
    });

    it('handles skipped, throwing, empty, binary, and invalidly named renderer results without hiding the comment', async () => {
      const none = deps(prShaEnv);
      await expect(reportRun(failedRun, signal, { artifact: () => undefined }, none.deps)).resolves.toEqual([
        { label: 'GitHub', text: 'https://github.com/octo/app/pull/41#issuecomment-5' },
        { label: 'GitHub artifact', text: 'not published: no report was rendered' },
      ]);

      const throws = deps(prShaEnv);
      await expect(
        reportRun(
          failedRun,
          signal,
          {
            artifact: () => {
              throw new Error('render boom');
            },
          },
          throws.deps,
        ),
      ).resolves.toEqual([
        { label: 'GitHub', text: 'https://github.com/octo/app/pull/41#issuecomment-5' },
        { label: 'GitHub artifact', text: 'not published: render boom' },
      ]);

      const empty = deps(prShaEnv);
      await expect(reportRun(failedRun, signal, { artifact: () => ({ format: 'html', body: '  \n' }) }, empty.deps)).resolves.toEqual([
        { label: 'GitHub', text: 'https://github.com/octo/app/pull/41#issuecomment-5' },
        { label: 'GitHub artifact', text: 'not published: artifact body is empty' },
      ]);

      const binary = deps(prShaEnv);
      await expect(reportRun(failedRun, signal, { artifact: () => ({ format: 'html', body: 'abc\0def' }) }, binary.deps)).resolves.toEqual([
        { label: 'GitHub', text: 'https://github.com/octo/app/pull/41#issuecomment-5' },
        { label: 'GitHub artifact', text: 'not published: artifact body contains binary data' },
      ]);

      for (const badName of ['   ', '12345', 'Report (1)', 'a'.repeat(232)]) {
        const invalid = deps(prShaEnv);
        const rows = await reportRun(failedRun, signal, { artifact: { report: htmlRenderer, name: badName } }, invalid.deps);
        expect(rows[0]).toEqual({ label: 'GitHub', text: 'https://github.com/octo/app/pull/41#issuecomment-5' });
        expect(rows[1]?.label).toBe('GitHub artifact');
        expect(rows[1]?.text).toContain('not published: invalid artifact name');
        expect(invalid.calls.filter((call) => call.method === 'PUT')).toHaveLength(0);
      }
    });

    it('runs comment and artifact independently so a failure in either never suppresses the other', async () => {
      const artifactFails = fakeGitHub({
        'GET *': () => json(200, []),
        'POST *': () => posted.clone(),
        'PUT *': () => json(404, { message: 'Not Found' }),
      });
      const d1 = deps(prShaEnv, artifactFails.fetch);
      await expect(reportRun(failedRun, signal, { artifact: htmlRenderer }, d1.deps)).resolves.toEqual([
        { label: 'GitHub', text: 'https://github.com/octo/app/pull/41#issuecomment-5' },
        {
          label: 'GitHub artifact',
          text: 'not published: could not publish pull request artifact on octo/app#41: pull request artifacts may not be available on this host, or the token lacks `permissions: pull-requests: write` ({"message":"Not Found"})',
        },
      ]);

      const commentFails = fakeGitHub({
        'GET *': () => json(200, []),
        'POST *': () => json(422, { message: 'Body is too long' }),
        'PUT *': () => uploaded.clone(),
      });
      const d2 = deps(prShaEnv, commentFails.fetch);
      await expect(reportRun(failedRun, signal, { artifact: htmlRenderer }, d2.deps)).resolves.toEqual([
        {
          label: 'GitHub',
          text: 'comment not posted: GitHub responded 422 to POST /repos/octo/app/issues/41/comments: {"message":"Body is too long"}',
        },
        { label: 'GitHub artifact', text: 'https://github.com/octo/app/pull/41/artifacts/7' },
      ]);
    });
  });
});

const execFileAsync = promisify(execFile);
const DIST_INDEX = new URL('../../dist/index.js', import.meta.url).href;

describe('github', () => {
  it('does not load e2e on import or factory construction until onRunFinished renders on Actions', async () => {
    const hook = [
      "import { registerHooks } from 'node:module';",
      'registerHooks({',
      '  resolve(specifier, context, next) {',
      "    if (specifier === 'e2e' || specifier.startsWith('e2e/')) process.stdout.write(`resolve:${specifier}\\n`);",
      '    return next(specifier, context);',
      '  },',
      '});',
    ].join('\n');
    const probe = [
      'const { github } = await import(process.env.DIST_INDEX);',
      'const reporter = github();',
      'process.stdout.write(`factory:${reporter.name}\\n`);',
      'const run = { ...JSON.parse(process.env.RUN_JSON), traces: new Map(), redact: (text) => text };',
      'const off = await reporter.onRunFinished(run, new AbortController().signal);',
      'process.stdout.write(`off:${off[0].text}\\n`);',
      'Object.assign(process.env, {',
      "  GITHUB_ACTIONS: 'true',",
      "  GITHUB_REPOSITORY: 'octo/app',",
      "  GITHUB_RUN_ID: '99',",
      "  GITHUB_EVENT_NAME: 'push',",
      "  GITHUB_WORKFLOW: 'e2e',",
      "  GITHUB_JOB: 'test',",
      '});',
      'const on = await reporter.onRunFinished(run, new AbortController().signal);',
      'process.stdout.write(`on:${on[0].text}\\n`);',
    ].join('\n');
    const cleanEnv = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith('GITHUB_') && !key.startsWith('GH_')),
    );
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ['--import', `data:text/javascript,${encodeURIComponent(hook)}`, '--input-type=module', '-e', probe],
      { env: { ...cleanEnv, DIST_INDEX, RUN_JSON: JSON.stringify(failedRun) } },
    );
    expect(stderr).toBe('');
    expect(stdout.trim().split('\n')).toEqual([
      'factory:github',
      'off:not posted: not running on GitHub Actions',
      'resolve:e2e',
      'on:not posted: push is not a pull request',
    ]);
  });
});
