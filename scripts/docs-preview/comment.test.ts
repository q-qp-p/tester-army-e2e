import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatComment, MARKER, pagePath, type ChangedFile } from './comment.ts';

const url = 'https://site-abc.vercel.app';
const sha = 'abcdef1234567890abcdef1234567890abcdef12';

function modified(...paths: string[]): ChangedFile[] {
  return paths.map((path) => ({ path, changeType: 'MODIFIED' }));
}

test('a docs file maps to the path the site serves it at', () => {
  assert.equal(pagePath('docs/quickstart.mdx'), '/docs/quickstart');
  assert.equal(pagePath('docs/index.mdx'), '/docs');
  assert.equal(pagePath('docs/integrations/index.mdx'), '/docs/integrations');
  assert.equal(pagePath('docs/ja/index.mdx'), '/docs/ja');
  assert.equal(pagePath('docs/reference/errors.mdx'), '/docs/reference/errors');
});

test('code, components, images, and config under docs/ are not pages', () => {
  for (const file of ['docs/examples/skill/a.mdx', 'docs/snippets/video.jsx', 'docs/images/a.png', 'docs/docs.json', 'README.md']) {
    assert.equal(pagePath(file), undefined, file);
  }
});

test('a ready preview links the docs and every changed page, English first', () => {
  const files = [
    ...modified('docs/ja/quickstart.mdx', 'docs/zh/ci.mdx', 'docs/ci/github-actions.mdx', 'docs/quickstart.mdx', 'docs/images/a.png'),
    { path: 'docs/old.mdx', changeType: 'DELETED' },
  ];
  assert.equal(
    formatComment({ kind: 'ready', url: `${url}/`, sha, files }),
    [
      MARKER,
      '### Docs preview',
      '',
      `Built from abcdef1: ${url}/docs`,
      '',
      'Changed pages:',
      '',
      `- [\`/docs/ci/github-actions\`](${url}/docs/ci/github-actions)`,
      `- [\`/docs/quickstart\`](${url}/docs/quickstart)`,
      `- [\`/docs/ja/quickstart\`](${url}/docs/ja/quickstart)`,
      `- [\`/docs/zh/ci\`](${url}/docs/zh/ci)`,
    ].join('\n'),
  );
});

test('a page whose path holds Markdown or URL syntax is not linked', () => {
  const files = modified('docs/a`](https://evil.example)`.mdx', 'docs/b c.mdx', 'docs/c?x=1.mdx', 'docs/quickstart.mdx');
  const comment = formatComment({ kind: 'ready', url, sha, files });
  assert.equal(comment.match(/^- \[/gm)?.length, 1);
  assert.match(comment, /\/docs\/quickstart/);
});

test('a change with no page links the docs only', () => {
  const comment = formatComment({ kind: 'ready', url, sha, files: modified('docs/docs.json') });
  assert.ok(comment.endsWith(`Built from abcdef1: ${url}/docs`));
});

test('an examples registry change links the examples page', () => {
  const comment = formatComment({ kind: 'ready', url, sha, files: modified('examples/icons/vite.svg') });
  assert.match(comment, /- \[`\/examples`\]\(https:\/\/site-abc\.vercel\.app\/examples\)$/);
});

test('a long list stops at 20 pages and counts the rest', () => {
  const files = modified(...Array.from({ length: 25 }, (_, i) => `docs/page-${i}.mdx`));
  const comment = formatComment({ kind: 'ready', url, sha, files });
  assert.equal(comment.match(/^- \[/gm)?.length, 20);
  assert.match(comment, /^- and 5 more$/m);
});

test("a fork's pull request names the command that previews its head", () => {
  assert.match(formatComment({ kind: 'awaiting-approval', sha }), /To preview abcdef1, comment `\/docs-preview abcdef1234567890abcdef1234567890abcdef12`\.$/);
});

test('a command for an older commit names the current head', () => {
  assert.match(
    formatComment({ kind: 'head-moved', requested: '1234567890abcdef1234567890abcdef12345678', sha }),
    /the command named 1234567, but the pull request's head is abcdef1\. Read the new commits, then comment `\/docs-preview abcdef1234567890abcdef1234567890abcdef12`\.$/,
  );
});

test('a failed build links the run', () => {
  const runUrl = 'https://github.com/o/r/actions/runs/1';
  assert.equal(
    formatComment({ kind: 'failed', sha, runUrl }),
    [MARKER, '### Docs preview', '', `The preview of abcdef1 failed to build. [Logs](${runUrl})`].join('\n'),
  );
});
