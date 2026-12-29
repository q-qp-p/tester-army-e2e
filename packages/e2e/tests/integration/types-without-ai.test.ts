import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const PACKAGE_ROOT = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const TSC = path.join(PACKAGE_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
const PEER_SEGMENTS = ['/node_modules/ai/', '/node_modules/@ai-sdk/'];

const PROBE = `import { credentials, expect, secrets, test, type E2EConfig, type RunEvent, type StepExecutor } from 'e2e';
import { defineEngine, type Engine } from 'e2e/engine';
import { run } from 'e2e/runner';
import type { RecordedVideo } from 'e2e';

declare const engine: Engine;
declare const event: RunEvent;
const own: StepExecutor = {
  name: 'own',
  async runStep() {
    return { status: 'passed', summary: 'done' };
  },
};
declare const videos: readonly RecordedVideo[];
// @ts-expect-error only e2e/experimental/video-review adds this matcher
void expect({ videos, start: 0 }).toPassVideoReview;
// @ts-expect-error only e2e/experimental/video-review adds this matcher
void expect.soft({ videos, start: 0 }).toPassVideoReview;
export default { targets: [{ engine }], agents: { default: { executor: own } } } satisfies E2EConfig;
export { credentials, defineEngine, event, expect, run, secrets, test };
`;

const TSCONFIG = {
  compilerOptions: {
    target: 'ES2023',
    lib: ['ES2023', 'DOM'],
    module: 'NodeNext',
    moduleResolution: 'NodeNext',
    strict: true,
    exactOptionalPropertyTypes: true,
    noEmit: true,
    types: ['node'],
  },
  files: ['probe.ts'],
};

interface ClosureEntry {
  readonly file: string;
  readonly reasons: readonly string[];
}

function parseExplainFiles(output: string, cwd: string): { closure: ClosureEntry[]; diagnostics: string[] } {
  const closure: ClosureEntry[] = [];
  const diagnostics: string[] = [];
  let current: { file: string; reasons: string[] } | undefined;
  for (const line of output.split('\n')) {
    if (line.trim() === '') continue;
    if (/\berror TS\d+:/.test(line)) {
      diagnostics.push(line.trim());
      current = undefined;
    } else if (/^\s/.test(line)) {
      current?.reasons.push(line.trim());
    } else {
      current = { file: path.resolve(cwd, line.trim()), reasons: [] };
      closure.push(current);
    }
  }
  return { closure, diagnostics };
}

function describePath(file: string): string {
  const relative = path.relative(PACKAGE_ROOT, file);
  return relative.startsWith('..') ? file : relative;
}

function describeReason(reason: string, cwd: string): string {
  return reason
    .replace(/ from file '([^']+)'/, (_match, importer: string) => ` from file '${describePath(path.resolve(cwd, importer))}'`)
    .replace(/ with packageId '[^']*'/, '');
}

describe('the e2e, e2e/engine, and e2e/runner types in a project without the ai package', () => {
  let dir: string;
  let closure: ClosureEntry[];
  let diagnostics: string[];

  beforeAll(async () => {
    dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'e2e-types-without-ai-')));
    mkdirSync(path.join(dir, 'node_modules', '@types'), { recursive: true });
    symlinkSync(PACKAGE_ROOT, path.join(dir, 'node_modules', 'e2e'), 'junction');
    symlinkSync(path.join(PACKAGE_ROOT, 'node_modules', '@types', 'node'), path.join(dir, 'node_modules', '@types', 'node'), 'junction');
    writeFileSync(path.join(dir, 'probe.ts'), PROBE);
    writeFileSync(path.join(dir, 'tsconfig.json'), `${JSON.stringify(TSCONFIG, null, 2)}\n`);
    const output = await execFileAsync(process.execPath, [TSC, '--project', dir, '--explainFiles'], { cwd: dir, maxBuffer: 64 * 1024 * 1024 })
      .then((result) => result.stdout, (error: Error & { stdout?: string }) => error.stdout ?? '');
    ({ closure, diagnostics } = parseExplainFiles(output, dir));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('resolves the entry points through the package exports and compiles', () => {
    expect(diagnostics).toEqual([]);
    const files = closure.map((entry) => entry.file);
    expect(files).toContain(path.join(PACKAGE_ROOT, 'dist', 'index.d.ts'));
    expect(files).toContain(path.join(PACKAGE_ROOT, 'dist', 'engine', 'index.d.ts'));
    expect(files).toContain(path.join(PACKAGE_ROOT, 'dist', 'runner.d.ts'));
  });

  it('reaches no file of the ai package or an @ai-sdk package', () => {
    const offenders = closure
      .filter((entry) => {
        const file = entry.file.replaceAll('\\', '/');
        return PEER_SEGMENTS.some((segment) => file.includes(segment));
      })
      .map((entry) => {
        const imports = new Set(entry.reasons.filter((reason) => reason.startsWith('Imported via')).map((reason) => describeReason(reason, dir)));
        return [describePath(entry.file), ...[...imports].map((reason) => `  ${reason}`)].join('\n');
      });
    expect(offenders, 'a public .d.ts imports from the AI SDK').toEqual([]);
  });
});
