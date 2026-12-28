import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SecretLedger } from '@e2e-dev/core/lib/internal/redact';
import { collect, excludingEntry, relativeToRoot, selectPositionals } from '../../src/collect/collect.ts';
import { select } from '../../src/collect/select.ts';
import { collectFile } from '../../src/collect/collect-file.ts';
import { resolveConfig } from '../../src/config/resolve-run.ts';
import { stubEngine } from '../helpers/fake-engine.ts';
import { gate } from '../helpers/gate.ts';
import { createProject } from '../helpers/run-project.ts';

const DISCOVERED = [
  'tests/a.e2e.ts',
  'tests/agent/b.e2e.ts',
  'tests/agent/nested/c.e2e.ts',
  'tests/lit{x}.e2e.ts',
  'tests/other/d.e2e.ts',
];

let root: string;
let caseInsensitiveFs = false;

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), 'e2e-collect-'));
  for (const file of [...DISCOVERED, 'tests/agent/notes.md']) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), '');
  }
  caseInsensitiveFs = existsSync(path.join(root, 'tests', 'Agent'));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('selectPositionals', () => {
  it('keeps every discovered file when there are no positionals', () => {
    expect(selectPositionals(root, DISCOVERED, [])).toEqual({ files: DISCOVERED, unmatched: [], lines: new Map() });
  });

  it('matches a file path exactly, relative or absolute', () => {
    expect(selectPositionals(root, DISCOVERED, ['tests/a.e2e.ts']).files).toEqual(['tests/a.e2e.ts']);
    expect(selectPositionals(root, DISCOVERED, ['./tests/a.e2e.ts']).files).toEqual(['tests/a.e2e.ts']);
    expect(selectPositionals(root, DISCOVERED, [path.join(root, 'tests', 'a.e2e.ts')]).files).toEqual([
      'tests/a.e2e.ts',
    ]);
  });

  it('matches every discovered file beneath a directory', () => {
    const expected = ['tests/agent/b.e2e.ts', 'tests/agent/nested/c.e2e.ts'];
    expect(selectPositionals(root, DISCOVERED, ['tests/agent']).files).toEqual(expected);
    expect(selectPositionals(root, DISCOVERED, ['tests/agent/']).files).toEqual(expected);
    expect(selectPositionals(root, DISCOVERED, ['./tests/agent']).files).toEqual(expected);
    expect(selectPositionals(root, DISCOVERED, ['.']).files).toEqual(DISCOVERED);
  });

  it('never selects a file the config globs did not discover', () => {
    const selection = selectPositionals(root, DISCOVERED, ['tests/agent', 'tests/agent/notes.md', 'notes.md', 'notes']);
    expect(selection.files).toEqual(['tests/agent/b.e2e.ts', 'tests/agent/nested/c.e2e.ts']);
    expect(selection.unmatched).toEqual(['tests/agent/notes.md', 'notes.md', 'notes']);
  });

  it('matches a bare file name anywhere beneath the root', () => {
    expect(selectPositionals(root, DISCOVERED, ['a.e2e.ts']).files).toEqual(['tests/a.e2e.ts']);
    expect(selectPositionals(root, DISCOVERED, ['c.e2e.ts']).files).toEqual(['tests/agent/nested/c.e2e.ts']);
  });

  it('matches a file name with every extension dropped', () => {
    expect(selectPositionals(root, DISCOVERED, ['b']).files).toEqual(['tests/agent/b.e2e.ts']);
    expect(selectPositionals(root, DISCOVERED, ['d']).files).toEqual(['tests/other/d.e2e.ts']);
    expect(selectPositionals(root, DISCOVERED, ['b.e2e']).unmatched).toEqual(['b.e2e']);
  });

  it('matches a trailing run of path segments', () => {
    expect(selectPositionals(root, DISCOVERED, ['agent/b.e2e.ts']).files).toEqual(['tests/agent/b.e2e.ts']);
    expect(selectPositionals(root, DISCOVERED, ['nested/c.e2e.ts']).files).toEqual(['tests/agent/nested/c.e2e.ts']);
    expect(selectPositionals(root, DISCOVERED, ['./agent/b.e2e.ts']).files).toEqual(['tests/agent/b.e2e.ts']);
  });

  it('never matches a name inside a path segment', () => {
    const selection = selectPositionals(root, DISCOVERED, ['ests/a.e2e.ts', 'e2e.ts', '.e2e.ts', 'gent/b.e2e.ts']);
    expect(selection.files).toEqual([]);
    expect(selection.unmatched).toEqual(['ests/a.e2e.ts', 'e2e.ts', '.e2e.ts', 'gent/b.e2e.ts']);
  });

  it('splits a trailing :line off any positional form and keeps the lines per file', () => {
    const selection = selectPositionals(root, DISCOVERED, ['tests/a.e2e.ts:12', 'b:7', 'agent/b.e2e.ts:9', 'tests/other/*.e2e.ts:3']);
    expect(selection.files).toEqual(['tests/a.e2e.ts', 'tests/agent/b.e2e.ts', 'tests/other/d.e2e.ts']);
    expect(selection.unmatched).toEqual([]);
    expect([...selection.lines]).toEqual([
      ['tests/a.e2e.ts', [12]],
      ['tests/agent/b.e2e.ts', [7, 9]],
      ['tests/other/d.e2e.ts', [3]],
    ]);
  });

  it('selects a file whole when any positional names it without a line', () => {
    const selection = selectPositionals(root, DISCOVERED, ['tests/a.e2e.ts:12', 'tests/a.e2e.ts', 'd.e2e.ts:4']);
    expect(selection.files).toEqual(['tests/a.e2e.ts', 'tests/other/d.e2e.ts']);
    expect([...selection.lines]).toEqual([['tests/other/d.e2e.ts', [4]]]);
  });

  it('reads :0 and a path that exists on disk as the path itself', () => {
    expect(selectPositionals(root, DISCOVERED, ['tests/a.e2e.ts:0']).unmatched).toEqual(['tests/a.e2e.ts:0']);
    writeFileSync(path.join(root, 'tests', 'a.e2e.ts:1'), '');
    try {
      const literal = selectPositionals(root, [...DISCOVERED, 'tests/a.e2e.ts:1'], ['tests/a.e2e.ts:1']);
      expect(literal.files).toEqual(['tests/a.e2e.ts:1']);
      expect(literal.lines.size).toBe(0);
    } finally {
      rmSync(path.join(root, 'tests', 'a.e2e.ts:1'));
    }
  });

  it('keeps names and globs case-sensitive on every filesystem', () => {
    const selection = selectPositionals(root, DISCOVERED, ['A.e2e.ts', 'B', 'Agent/b.e2e.ts', 'tests/Agent/*.e2e.ts']);
    expect(selection.files).toEqual([]);
    expect(selection.unmatched).toEqual(['A.e2e.ts', 'B', 'Agent/b.e2e.ts', 'tests/Agent/*.e2e.ts']);
  });

  it('matches a glob against the discovered files with the config grammar', () => {
    expect(selectPositionals(root, DISCOVERED, ['tests/*.e2e.ts']).files).toEqual(['tests/a.e2e.ts', 'tests/lit{x}.e2e.ts']);
    expect(selectPositionals(root, DISCOVERED, ['tests/**/c.e2e.ts']).files).toEqual([
      'tests/agent/nested/c.e2e.ts',
    ]);
    expect(selectPositionals(root, DISCOVERED, ['tests/?.e2e.ts']).files).toEqual(['tests/a.e2e.ts']);
    expect(selectPositionals(root, DISCOVERED, ['**/*.e2e.ts']).files).toEqual(DISCOVERED);
  });

  it('unions directories, globs, and names and preserves discovery order', () => {
    const selection = selectPositionals(root, DISCOVERED, ['tests/other', 'tests/agent/*.e2e.ts', 'a']);
    expect(selection.files).toEqual(['tests/a.e2e.ts', 'tests/agent/b.e2e.ts', 'tests/other/d.e2e.ts']);
    expect(selection.unmatched).toEqual([]);
  });

  it('reports each positional that selected nothing, as written', () => {
    const selection = selectPositionals(root, DISCOVERED, ['tests/agnet', 'tests/*.spec.ts', 'tests/a.e2e.ts']);
    expect(selection.files).toEqual(['tests/a.e2e.ts']);
    expect(selection.unmatched).toEqual(['tests/agnet', 'tests/*.spec.ts']);
  });

  it('rejects a positional outside the project root', () => {
    expect(() => selectPositionals(root, DISCOVERED, ['../elsewhere.e2e.ts'])).toThrow(/outside the project root/);
    expect(() => selectPositionals(root, DISCOVERED, ['tests/../../x.e2e.ts'])).toThrow(/outside the project root/);
  });

  it('rejects a malformed glob with INVALID_GLOB', () => {
    expect(() => selectPositionals(root, DISCOVERED, ['tests/**agent/*.ts'])).toThrow(/complete path segment/);
    expect(() => selectPositionals(root, DISCOVERED, ['tests/{a,b}.e2e.ts'])).toThrow(/brace expansion/);
    expect(() => selectPositionals(root, DISCOVERED, ['tests/*.e2e.[jt]s'])).toThrow(/character classes/);
  });

  it('selects an existing file by its path whatever its name is spelled with', () => {
    expect(selectPositionals(root, DISCOVERED, ['tests/lit{x}.e2e.ts']).files).toEqual(['tests/lit{x}.e2e.ts']);
    expect(() => selectPositionals(root, DISCOVERED, ['tests/lit{y}.e2e.ts'])).toThrow(/brace expansion/);
  });

  it('follows on-disk casing for existing files and directories on a case-insensitive filesystem', (ctx) => {
    if (!caseInsensitiveFs) ctx.skip();
    expect(selectPositionals(root, DISCOVERED, ['tests/Agent']).files).toEqual([
      'tests/agent/b.e2e.ts',
      'tests/agent/nested/c.e2e.ts',
    ]);
    expect(selectPositionals(root, DISCOVERED, ['TESTS/A.e2e.ts']).files).toEqual(['tests/a.e2e.ts']);
  });

  it('treats a differently cased path as unmatched on a case-sensitive filesystem', (ctx) => {
    if (caseInsensitiveFs) ctx.skip();
    const selection = selectPositionals(root, DISCOVERED, ['tests/Agent', 'TESTS/A.e2e.ts']);
    expect(selection.files).toEqual([]);
    expect(selection.unmatched).toEqual(['tests/Agent', 'TESTS/A.e2e.ts']);
  });
});

describe('collect', () => {
  const gateKey = 'e2e.test.abortedLoadGate';

  it.each([
    {
      resumes: 'from an import',
      helper: `await globalThis['${gateKey}'].opened;`,
      declares: `await import('./helper.ts');
test('opens', () => {});`,
    },
    {
      resumes: 'in a callback a helper runs',
      helper: `export async function whenOpened(declare) {
  await globalThis['${gateKey}'].opened;
  declare();
}`,
      declares: `const { whenOpened } = await import('./helper.ts');
await whenOpened(() => test('opens', () => {}));`,
    },
    {
      resumes: 'in a helper that declares the test itself',
      helper: `import { test } from 'e2e';
export async function declareWhenOpened() {
  await globalThis['${gateKey}'].opened;
  test('opens', () => {});
}`,
      declares: `const { declareWhenOpened } = await import('./helper.ts');
await declareWhenOpened();`,
    },
  ])('keeps a file whose load was aborted out of the collection that is running when it resumes $resumes', async ({ helper: helperSource, declares }) => {
    const helper = gate();
    let started = gate();
    Object.assign(globalThis, { [gateKey]: { opened: helper.promise, evaluating: () => started.open() } });
    const project = createProject({
      'tests/helper.ts': helperSource,
      'tests/slow.e2e.ts': `import { test } from 'e2e';
globalThis['${gateKey}'].evaluating();
${declares}
`,
    });
    try {
      const file = path.join(project.dir, 'tests', 'slow.e2e.ts');
      const abort = new AbortController();
      const aborted = collectFile(file, 'collect', new SecretLedger(), undefined, undefined, abort.signal);
      await started.promise;
      abort.abort();
      await expect(aborted).rejects.toMatchObject({ code: 'CANCELLED' });

      started = gate();
      const next = collectFile(file, 'collect', new SecretLedger());
      await started.promise;
      helper.open();
      expect((await next).tests.map(({ title }) => title)).toEqual(['opens']);
    } finally {
      Reflect.deleteProperty(globalThis, gateKey);
      project.cleanup();
    }
  });

  it('names look-alike files under the directory a ./-prefixed glob starts in', async () => {
    const projectRoot = mkdtempSync(path.join(tmpdir(), 'e2e-near-miss-'));
    try {
      mkdirSync(path.join(projectRoot, 'tests'));
      writeFileSync(path.join(projectRoot, 'tests', 'login.test.ts'), '');
      const config = resolveConfig(
        { targets: [{ name: 'web', engine: stubEngine('web') }], tests: './tests/**/*.e2e.ts' },
        { projectRoot, env: {} as NodeJS.ProcessEnv },
      );
      const collection = await collect(config);
      expect(collection.files).toEqual([]);
      expect(collection.nearMisses).toEqual(['tests/login.test.ts']);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it('collects no file that a "!" exclusion names, and never offers one as a look-alike', async () => {
    const projectRoot = mkdtempSync(path.join(tmpdir(), 'e2e-exclude-'));
    try {
      for (const file of ['tests/wip/b.e2e.ts', 'tests/wip/c.test.ts', 'tests/login.test.ts']) {
        mkdirSync(path.dirname(path.join(projectRoot, file)), { recursive: true });
        writeFileSync(path.join(projectRoot, file), '');
      }
      const resolve = (): ReturnType<typeof resolveConfig> =>
        resolveConfig(
          { targets: [{ name: 'web', engine: stubEngine('web') }], tests: ['tests/**/*.e2e.ts', '!tests/wip/**'] },
          { projectRoot, env: {} as NodeJS.ProcessEnv },
        );
      const empty = await collect(resolve());
      expect(empty.files).toEqual([]);
      expect(empty.nearMisses).toEqual(['tests/login.test.ts']);
      writeFileSync(path.join(projectRoot, 'tests', 'a.e2e.ts'), '');
      expect((await collect(resolve())).files.map((file) => file.file)).toEqual(['tests/a.e2e.ts']);
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});

describe('relativeToRoot', () => {
  it('normalizes Windows paths inside the root with / separators', () => {
    const win = path.win32;
    expect(relativeToRoot('C:\\proj', 'C:\\proj\\tests\\a.e2e.ts', win)).toBe('tests/a.e2e.ts');
    expect(relativeToRoot('C:\\proj', 'c:\\proj\\tests\\agent\\', win)).toBe('tests/agent');
    expect(relativeToRoot('C:\\proj', 'tests\\agent', win)).toBe('tests/agent');
    expect(relativeToRoot('C:\\proj', 'C:\\proj', win)).toBe('.');
  });

  it('rejects Windows paths on another drive or UNC share as outside the root', () => {
    const win = path.win32;
    expect(() => relativeToRoot('C:\\proj', 'D:\\proj\\tests\\a.e2e.ts', win)).toThrow(/outside the project root/);
    expect(() => relativeToRoot('C:\\proj', '\\\\server\\share\\tests\\a.e2e.ts', win)).toThrow(
      /outside the project root/,
    );
    expect(() => relativeToRoot('\\\\server\\share\\proj', 'C:\\proj\\tests\\a.e2e.ts', win)).toThrow(
      /outside the project root/,
    );
    expect(() => relativeToRoot('C:\\proj', 'C:\\other\\a.e2e.ts', win)).toThrow(/outside the project root/);
  });
});

describe('excludingEntry', () => {
  const tests = ['tests/**/*.e2e.ts', '!tests/agent/**'];

  it('names the ! entry that takes out the file a positional names', () => {
    expect(excludingEntry(root, tests, 'tests/agent/b.e2e.ts')).toBe('!tests/agent/**');
    expect(excludingEntry(root, tests, 'tests/agent/b.e2e.ts:3')).toBe('!tests/agent/**');
    expect(excludingEntry(root, tests, 'tests/a.e2e.ts')).toBeUndefined();
    expect(excludingEntry(root, tests, 'tests/agent/*.e2e.ts')).toBeUndefined();
    expect(excludingEntry(root, tests, 'tests/agent/notes.md')).toBeUndefined();
  });

  it('finds the excluded file a bare name or a path suffix names', () => {
    expect(excludingEntry(root, tests, 'b.e2e.ts')).toBe('!tests/agent/**');
    expect(excludingEntry(root, tests, 'nested/c.e2e.ts')).toBe('!tests/agent/**');
    expect(excludingEntry(root, tests, 'b')).toBe('!tests/agent/**');
    expect(excludingEntry(root, tests, 'd.e2e.ts')).toBeUndefined();
    expect(excludingEntry(root, tests, 'missing.e2e.ts')).toBeUndefined();
  });

  it('compares an existing file in its on-disk casing on a case-insensitive filesystem', (ctx) => {
    if (!caseInsensitiveFs) ctx.skip();
    expect(excludingEntry(root, tests, 'Tests/Agent/b.e2e.ts')).toBe('!tests/agent/**');
  });
});

describe('near-miss and unmatched positional diagnostics', () => {
  it('finds *.e2e.ts files placed outside the default tests/ directory and notes existing unmatched positionals', async () => {
    const project = createProject({
      'e2e/login.e2e.ts': '',
      'dist/compiled.e2e.ts': '',
      'packages/app/dist/compiled.e2e.ts': '',
    });
    try {
      const resolved = resolveConfig({ targets: [{ name: 'web', engine: stubEngine('web') }] }, { projectRoot: project.dir });
      const empty = await collect(resolved);
      expect(empty.nearMisses).toEqual(['e2e/login.e2e.ts']);
      expect(() => select(empty, resolved)).toThrow('set tests in the config to "e2e/**/*.e2e.ts"');

      mkdirSync(path.join(project.dir, 'tests'), { recursive: true });
      writeFileSync(path.join(project.dir, 'tests/ok.e2e.ts'), '');
      const partial = await collect(resolved, ['e2e/login.e2e.ts']);
      expect(() => select(partial, resolved)).toThrow('e2e/login.e2e.ts (exists, but does not match the config globs: "tests/**/*.e2e.ts")');
    } finally {
      project.cleanup();
    }
  });

  it('keeps files excluded by one target out of near-miss discovery across other targets', async () => {
    const project = createProject({ 'a/wip/checkout.e2e.ts': '' });
    try {
      const resolved = resolveConfig(
        {
          targets: [
            { name: 'a', engine: stubEngine('web'), tests: ['a/**/*.e2e.ts', '!a/wip/**'] },
            { name: 'b', engine: stubEngine('web'), tests: ['b/**/*.e2e.ts'] },
          ],
        },
        { projectRoot: project.dir },
      );
      const empty = await collect(resolved);
      expect(empty.nearMisses).toEqual([]);
    } finally {
      project.cleanup();
    }
  });
});
