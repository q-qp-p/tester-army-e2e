import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { EngineEvent } from '@e2e-dev/core/lib/engine/index';
import { resultSegment } from '../../src/run/result-paths.ts';
import type { RunOutcome } from '../../src/run/runner.ts';
import { createFakeEngine, type FakeEngineHandle } from '../helpers/fake-engine.ts';
import { assertValidReport } from '../helpers/report-schema.ts';
import { contentsUnder, createProject, resultByTitle, runExisting, runProject, type FixtureProject } from '../helpers/run-project.ts';

const SIBLING = 'sibling-value-9154';

const SUITE = `import { secrets, test } from 'e2e';

test.describe('members', { serial: true }, () => {
  test('first member', async ({ screen }) => {
    await screen.navigate('/one');
  });

  test('member with no step', async () => {
    globalThis.emitAppLog({ type: 'console', level: 'warning', text: 'from a member with no step' });
  });
});

test('keeps each context apart', async ({ screen, launch }) => {
  await screen.navigate('/own');
  const made = await launch({ name: 'made' });
  await made.screen.navigate('/sibling');
  await made.screen.getByLabel('Field').fill(secrets.get('sibling'));
  await made.screen.navigate('/sibling-echo');
  await made.dispose();
  await screen.navigate('/echo');
});

test('passes under retain-on-failure', { trace: 'retain-on-failure' }, async ({ screen, launch }) => {
  await screen.navigate('/own');
  const made = await launch({ name: 'made' });
  await made.screen.navigate('/two');
});

test('fails under retain-on-failure', { trace: 'retain-on-failure' }, async ({ screen }) => {
  await screen.navigate('/own');
  throw new Error('planted');
});
`;

const SETUP = `import { test } from 'e2e';

test.setup('passes but never saves its session', { sessions: ['seeded'], trace: 'retain-on-failure' }, async ({ screen }) => {
  await screen.navigate('/own');
});
`;

const CONSUMER = `import { test } from 'e2e';

test('needs the setup to run', { session: 'seeded' }, async ({ screen }) => {
  await screen.navigate('/own');
});
`;

const BLOCK = `import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'e2e';

/** Puts a file where the running attempt's \`logs\` directory goes, so no app log file can be written there. */
async function block(screen) {
  let dir = path.dirname(await screen.screenshot('here'));
  while (!/^attempt-\\d+$/.test(path.basename(dir))) dir = path.dirname(dir);
  writeFileSync(path.join(dir, 'logs'), 'a file where the directory goes');
  await screen.navigate('/block');
}
`;

const BLOCKED = `${BLOCK}
test('blocked', async ({ screen }) => {
  await block(screen);
});
`;

const BLOCKED_MEMBERS = `${BLOCK}
test.describe('members', { serial: true }, () => {
  test('first member', async ({ screen }) => {
    await block(screen);
  });

  test('second member', async ({ screen }) => {
    await screen.navigate('/two');
  });
});
`;

interface Globals {
  emitAppLog?: (event: EngineEvent) => void;
}

function loggingEngine(): FakeEngineHandle['engine'] {
  const fake: FakeEngineHandle = createFakeEngine({
    logs: true,
    errors: true,
    artifacts: true,
    scene: () => [{ id: 'field', role: 'textbox', name: 'Field', value: '' }],
    onNavigate: (url, index) => {
      const emit = (event: EngineEvent): void => fake.opens[index]?.onEvent?.(event);
      const { pathname } = new URL(url);
      if (pathname === '/sibling-echo') {
        emit({ type: 'console', level: 'info', text: `context has ${SIBLING}` });
        return;
      }

      if (pathname === '/echo') {
        emit({ type: 'console', level: 'warning', text: `echo ${SIBLING}` });
        return;
      }

      if (pathname === '/one') {
        (globalThis as Globals).emitAppLog = emit;
      }

      emit({ type: 'console', level: 'warning', text: `opened ${pathname}` });
    },
  });
  return fake.engine;
}

function readLines(project: FixtureProject, reportPath: string | undefined): unknown[] {
  return readFileSync(path.join(project.dir, '.e2e/results', reportPath ?? ''), 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line): unknown => JSON.parse(line));
}

describe('app log files', { timeout: 120_000 }, () => {
  let project: FixtureProject;
  let outcome: RunOutcome;

  const tracePage = (title: string): string => {
    const result = outcome.report.run.results.find((candidate) => candidate.titlePath.at(-1) === title);
    return readFileSync(path.join(project.dir, '.e2e/results', result === undefined ? '' : resultSegment(result), 'trace.md'), 'utf8');
  };

  beforeAll(async () => {
    project = createProject({ 'tests/logs.e2e.ts': SUITE, 'tests/auth.setup.e2e.ts': SETUP, 'tests/consumer.e2e.ts': CONSUMER });
    outcome = await runExisting(project, {
      config: {
        targets: [{ name: 'logging', engine: loggingEngine() }],
        cache: 'off',
        trace: 'on',
        secrets: { sibling: () => SIBLING },
      },
    });
  }, 120_000);

  afterAll(() => {
    project?.cleanup();
    delete (globalThis as Globals).emitAppLog;
  });

  it('writes a file per context, names each in the report and on the trace page, and redacts a closed context\'s secret in both', () => {
    const result = resultByTitle(outcome, 'keeps each context apart');
    expect(result.status).toBe('passed');
    const files = result.attempts[0]!.artifacts.filter((artifact) => artifact.kind === 'log');
    expect(files.map((artifact) => [artifact.actor, artifact.path?.split('/').slice(-2).join('/')])).toEqual([
      ['made', 'logs/made.jsonl'],
      [undefined, 'logs/default.jsonl'],
    ]);
    for (const file of files) {
      expect(file).toMatchObject({ mediaType: 'application/x-ndjson', redaction: 'complete', producer: { kind: 'attempt' }, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    }
    expect(readLines(project, files[0]?.path)).toEqual([
      { kind: 'log', at: expect.any(String), level: 'warning', text: 'opened /sibling' },
      { kind: 'log', at: expect.any(String), level: 'info', text: 'context has <secret:sibling>' },
    ]);
    expect(readLines(project, files[1]?.path)).toEqual([
      { kind: 'log', at: expect.any(String), level: 'warning', text: 'opened /own' },
      { kind: 'log', at: expect.any(String), level: 'warning', text: 'echo <secret:sibling>' },
    ]);
    const page = tracePage(result.test.title);
    expect(page).toContain('[made app log](attempt-1/logs/made.jsonl)');
    expect(page).toContain('[app log](attempt-1/logs/default.jsonl)');
    assertValidReport(outcome.report);
  });

  it('writes each serial group member a file of its own, one with no step included, and links each member\'s page to its own alone', () => {
    const attempt = outcome.report.run.serialGroups[0]!.attempts[0]!;
    expect(attempt.members.map((member) => member.steps.length)).toEqual([1, 0]);
    const files = attempt.artifacts.filter((artifact) => artifact.kind === 'log');
    expect(files.map((artifact) => attempt.members.findIndex((member) => artifact.id.startsWith(`${member.id}:artifact:`)))).toEqual([0, 1]);
    expect(files.map((artifact) => readLines(project, artifact.path))).toEqual([
      [{ kind: 'log', at: expect.any(String), level: 'warning', text: 'opened /one' }],
      [{ kind: 'log', at: expect.any(String), level: 'warning', text: 'from a member with no step' }],
    ]);
    const names = files.map((artifact) => path.basename(artifact.path ?? ''));
    for (const [index, title] of ['first member', 'member with no step'].entries()) {
      const page = tracePage(title);
      expect(page).toContain(`logs/${names[index]}`);
      expect(page).not.toContain(`logs/${names[1 - index]}`);
    }
  });

  it('writes no file for an attempt that keeps no trace, and one for an attempt that does', () => {
    const logs = (title: string): string[] =>
      resultByTitle(outcome, title).attempts[0]!.artifacts.filter((artifact) => artifact.mediaType === 'application/x-ndjson').map((artifact) => path.basename(artifact.path ?? ''));
    expect(logs('passes under retain-on-failure')).toEqual([]);
    expect(logs('fails under retain-on-failure')).toEqual(['default.jsonl']);
    expect(resultByTitle(outcome, 'passes but never saves its session').attempts[0]?.error?.code).toBe('SESSION_CONTRACT');
    expect(logs('passes but never saves its session')).toEqual(['default.jsonl']);
  });

  it('leaves no secret value in any file the run wrote, nor in the report', () => {
    for (const [file, text] of contentsUnder(path.join(project.dir, '.e2e'))) expect(text, file).not.toContain(SIBLING);
    expect(JSON.stringify(outcome.report)).not.toContain(SIBLING);
  });
});

describe('app log files that cannot be written', { timeout: 120_000 }, () => {
  let outcome: RunOutcome;
  let membersOutcome: RunOutcome;

  beforeAll(async () => {
    const config = { targets: [{ name: 'logging', engine: loggingEngine() }], cache: 'off', trace: 'on' } as const;

    const run = await runProject({ 'tests/blocked.e2e.ts': BLOCKED }, { config });
    run.project.cleanup();
    outcome = run.outcome;

    const membersRun = await runProject({ 'tests/blocked.e2e.ts': BLOCKED_MEMBERS }, { config });
    membersRun.project.cleanup();
    membersOutcome = membersRun.outcome;
  }, 120_000);

  it('fails the attempt\'s cleanup and the run, though the test passed', () => {
    const attempt = resultByTitle(outcome, 'blocked').attempts[0]!;
    expect(attempt.status).toBe('passed');
    expect(attempt.cleanup).toBe('failed');
    expect(attempt.secondaryErrors).toEqual([expect.objectContaining({ phase: 'cleanup' })]);
    expect(attempt.artifacts.filter((artifact) => artifact.kind === 'log')).toEqual([]);
    expect(outcome.exitCode).not.toBe(0);
    assertValidReport(outcome.report);
  });

  it('fails a serial group\'s cleanup when a member\'s file cannot be written, keeping each error on its own member', () => {
    const attempt = membersOutcome.report.run.serialGroups[0]!.attempts[0]!;
    expect(attempt.status).toBe('passed');
    expect(attempt.cleanup).toBe('failed');
    expect(attempt.secondaryErrors).toEqual([]);
    expect(attempt.members.map((member) => member.secondaryErrors)).toEqual([[expect.objectContaining({ phase: 'cleanup' })], [expect.objectContaining({ phase: 'cleanup' })]]);
    expect(membersOutcome.exitCode).not.toBe(0);
    assertValidReport(membersOutcome.report);
  });
});
