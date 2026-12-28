import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import picocolors from 'picocolors';
import { resultId } from '@e2e-dev/core/lib/internal/ids';
import { visibleWidth } from '../../src/report/format.ts';
import { DotProgress } from '../../src/report/dot.ts';
import { LineProgress } from '../../src/report/line.ts';
import { ListReporter } from '../../src/report/list.ts';
import { stepLine } from '../../src/report/list-steps.ts';
import { userFrame } from '../../src/report/code-frame.ts';
import type { CacheWrite } from '@e2e-dev/core/lib/cache/context';
import type { RunEventFact, RunEventOf, RunEventResult } from '../../src/run/events.ts';
import { stepPromptKeys } from '../../src/cli/step.ts';
import { pauseEvents, type HeldStep, type NumberedStep, type StepPrompt } from '../../src/run/step-hold.ts';
import type { ResultStatus, AttemptRecord, SerialGroupRecord, SerialMemberRecord, SkipInfo } from '../../src/run/records.ts';
import type { ReportSystemLoad } from '../../src/report/build.ts';

// oxlint-disable-next-line no-control-regex -- terminal escape sequences contain control characters
const ANSI_PATTERN = /\u001b\[[0-9;?]*[a-zA-Z]/g;

function capture() {
  const lines: string[] = [];
  return {
    lines,
    output: { write: (line: string) => lines.push(line.replace(ANSI_PATTERN, '')) },
  };
}

function attempt(overrides: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    id: 'attempt-1',
    index: 0,
    status: 'passed',
    startedAt: new Date(0).toISOString(),
    durationMs: 120,
    steps: [],
    artifacts: [],
    secondaryErrors: [],
    cleanup: 'complete',
    ...overrides,
  };
}

function result(overrides: {
  status: ResultStatus;
  title?: string[];
  id?: string;
  file?: string;
  declarationIndex?: number;
  target?: string;
  selected?: boolean;
  attempts?: AttemptRecord[];
  skipReason?: string;
  skip?: SkipInfo;
  serialGroupId?: string;
  agent?: string;
  repeat?: number;
  line?: number;
}): RunEventResult {
  const file = overrides.file ?? 'tests/case.e2e.ts';
  return {
    test: {
      titlePath: overrides.title ?? ['suite', 'case'],
      id: overrides.id ?? 'test-1',
      file,
      declarationIndex: overrides.declarationIndex ?? 0,
      ...(overrides.line === undefined ? {} : { source: { file: `/project/${file}`, line: overrides.line, column: 1 } }),
    },
    target: { name: overrides.target ?? 'chromium', platform: 'web' },
    agent: overrides.agent ?? 'default',
    repeat: overrides.repeat ?? 0,
    status: overrides.status,
    selected: overrides.selected ?? true,
    skip:
      overrides.skip ??
      (overrides.skipReason === undefined
        ? undefined
        : { reason: overrides.skipReason }),
    attempts: overrides.serialGroupId === undefined ? (overrides.attempts ?? [attempt()]) : [],
    ...(overrides.serialGroupId === undefined ? {} : { serialGroupId: overrides.serialGroupId }),
  } as unknown as RunEventResult;
}

function serialMember(testId: string, overrides: Partial<SerialMemberRecord> = {}): SerialMemberRecord {
  return {
    id: `member-${testId}`,
    index: 0,
    testId,
    status: 'passed',
    startedAt: new Date(0).toISOString(),
    durationMs: 100,
    steps: [],
    secondaryErrors: [],
    ...overrides,
  };
}

function serialGroup(
  id: string,
  attempts: { members: SerialMemberRecord[]; error?: SerialMemberRecord['error'] }[],
  overrides: Partial<SerialGroupRecord> = {},
): RunEventFact {
  const group: SerialGroupRecord = {
    id,
    serialId: 'wizard',
    declarationIndex: 0,
    file: 'tests/case.e2e.ts',
    titlePath: ['wizard'],
    targetId: 'chromium',
    platform: 'web',
    agent: 'default',
    repeat: 0,
    memberTestIds: [...new Set(attempts.flatMap((entry) => entry.members.map((member) => member.testId)))],
    status: 'passed',
    attempts: attempts.map((entry, index) => ({
      id: `group-attempt-${index}`,
      cutRetry: false,
      index,
      status: entry.error === undefined ? 'passed' : 'failed',
      startedAt: new Date(0).toISOString(),
      durationMs: entry.members.reduce((total, member) => total + member.durationMs, 0),
      members: entry.members,
      artifacts: [],
      ...(entry.error === undefined ? {} : { error: entry.error }),
      secondaryErrors: [],
      cleanup: 'complete',
    })),
    ...overrides,
  };
  return { type: 'serial-group', group };
}

function runStarted(
  overrides: { ci?: boolean; targets?: string[]; projectRoot?: string; model?: string; judge?: string; stepping?: true } = {},
): RunEventFact {
  const projectRoot = overrides.projectRoot ?? '/project';
  return {
    type: 'run-started',
    runId: 'run-1',
    projectId: 'project',
    projectRoot,
    artifactsRoot: `${projectRoot}/.e2e/artifacts`,
    ...(overrides.ci === true ? { ci: {} } : {}),
    runner: { name: 'e2e', version: '0.0.0' },
    environment: { os: 'linux 6.0.0', arch: 'x64', runtime: 'node v24.0.0' },
    targets: overrides.targets ?? ['chromium'],
    ...(overrides.model === undefined ? {} : { model: overrides.model }),
    ...(overrides.judge === undefined ? {} : { judge: overrides.judge }),
    ...(overrides.stepping === undefined ? {} : { stepping: overrides.stepping }),
  };
}

type ShownPrompt = Pick<StepPrompt, 'steps' | 'holdSteps'> & { help: boolean; viewer?: boolean; keyboard?: false };
const pausesOf = new WeakMap<ListReporter, ReturnType<typeof pauseEvents>>();
function showStepPrompt(reporter: ListReporter, shown: ShownPrompt | undefined): void {
  const pauses = pausesOf.get(reporter) ?? pauseEvents(reporter.handle, () => undefined);
  pausesOf.set(reporter, pauses);
  if (shown === undefined) return pauses.show(undefined);
  const keys =
    shown.keyboard === false
      ? []
      : stepPromptKeys({ pause: shown.steps[0].step.kind === 'pause', steps: shown.steps.length, help: shown.help, holdSteps: shown.holdSteps, viewer: shown.viewer === true });
  pauses.show({ steps: shown.steps, holdSteps: shown.holdSteps, keys });
}

function plan(files: { file: string; target?: string; tests: number }[]): RunEventFact {
  const planned = files.map((entry) => ({
    file: entry.file,
    target: entry.target ?? 'chromium',
    tests: entry.tests,
  }));
  return {
    type: 'collected',
    total: planned.reduce((sum, entry) => sum + entry.tests, 0),
    files: planned,
    repeatEach: 1,
    tests: [],
  };
}

function finished(record: RunEventResult): RunEventFact {
  return { type: 'test-finished', result: record };
}

function runFinished(
  overrides: {
    status?: 'passed' | 'failed' | 'error' | 'interrupted';
    exitCode?: 0 | 1 | 2 | 130;
    reportPath?: string;
    aiTracePath?: string;
    systemLoad?: ReportSystemLoad;
  } = {},
): RunEventFact {
  return {
    type: 'run-finished',
    status: overrides.status ?? 'passed',
    exitCode: overrides.exitCode ?? 0,
    ...(overrides.reportPath === undefined ? {} : { reportPath: overrides.reportPath }),
    ...(overrides.aiTracePath === undefined ? {} : { aiTracePath: overrides.aiTracePath }),
    ...(overrides.systemLoad === undefined ? {} : { systemLoad: overrides.systemLoad }),
  };
}

function testStarted(
  testId: string,
  title: string,
  target: string,
  file = 'tests/case.e2e.ts',
  serialId?: string,
): RunEventFact {
  return { type: 'test-started', testId, agent: 'default', repeat: 0, title, file, serialId, target };
}

function failedAttempt(message: string, stack?: string): AttemptRecord {
  return attempt({
    status: 'failed',
    error: {
      category: 'test',
      code: 'ASSERTION_FAILED',
      message,
      retryable: false,
      ...(stack === undefined ? {} : { stack }),
    },
  });
}

function plainReporter(output: { write(line: string): void; raw?(text: string): void }, live = false) {
  return new ListReporter(output, { live, colors: false });
}

function serviceReady(reporter: ListReporter): void {
  const app = { kind: 'service', name: 'app', label: 'service "app"' } as const;
  reporter.handle({ type: 'setup', step: app, state: 'started' });
  reporter.handle({ type: 'setup', step: app, state: 'finished', durationMs: 900 });
}

function workerNotice(reporter: ListReporter): void {
  reporter.handle({ type: 'notice', target: 'chromium', level: 'info', source: { kind: 'worker', target: 'chromium' }, message: 'worker 1: watch live at https://live.example' });
}

function withTerminalSize(size: { rows?: number; columns?: number }): () => void {
  const saved = { rows: process.stdout.rows, columns: process.stdout.columns };
  const set = (key: 'rows' | 'columns', value: number | undefined) =>
    Object.defineProperty(process.stdout, key, { value, configurable: true, writable: true });
  set('rows', size.rows);
  set('columns', size.columns);
  return () => {
    set('rows', saved.rows);
    set('columns', saved.columns);
  };
}

describe('ListReporter', () => {
  it('titles the later runs of a repeated test and keeps each run its own line', () => {
    const { lines, output } = capture();
    const reporter = plainReporter(output);
    reporter.handle(runStarted());
    reporter.handle(plan([{ file: 'tests/checkout.e2e.ts', tests: 3 }]));
    lines.length = 0;
    for (const repeat of [0, 1, 2]) {
      reporter.handle(finished(result({ status: repeat === 1 ? 'failed' : 'passed', id: 't1', repeat, file: 'tests/checkout.e2e.ts', title: ['pays'], attempts: [attempt({ durationMs: 80 })] })));
    }
    const block = lines.join('\n');
    expect(block).toContain('pays 80ms');
    expect(block).toContain('pays (repeat #1)');
    expect(block).toContain('pays (repeat #2) 80ms');
  });

  describe('file blocks', () => {
    it('without a live window, prints each test as it finishes and the file line once the file completes', () => {
      const { lines, output } = capture();
      const reporter = plainReporter(output);
      reporter.handle(runStarted());
      reporter.handle(plan([{ file: 'tests/auth.e2e.ts', tests: 2 }]));
      lines.length = 0;
      reporter.handle(finished(
        result({ status: 'passed', id: 'a', file: 'tests/auth.e2e.ts', title: ['auth', 'signs in'], attempts: [attempt({ durationMs: 80 })] }),
      ));
      expect(lines).toEqual(['   ✓ |chromium| tests/auth.e2e.ts > auth > signs in 80ms']);
      reporter.handle(finished(
        result({ status: 'failed', id: 'b', file: 'tests/auth.e2e.ts', title: ['auth', 'signs out'], attempts: [failedAttempt('still signed in')] }),
      ));
      expect(lines).toEqual([
        '   ✓ |chromium| tests/auth.e2e.ts > auth > signs in 80ms',
        '   × |chromium| tests/auth.e2e.ts > auth > signs out 120ms',
        '     → still signed in',
        ' ❯ |chromium| tests/auth.e2e.ts (2 tests | 1 failed) 200ms',
      ]);
    });

    it('with a live window, prints one line per file with its badge, counts, and total duration once the file completes', () => {
      const { lines, output } = capture();
      const reporter = plainReporter({ ...output, raw: () => {} }, true);
      reporter.handle(runStarted());
      reporter.handle(plan([{ file: 'tests/auth.e2e.ts', tests: 2 }, { file: 'tests/home.e2e.ts', tests: 1 }]));
      lines.length = 0;
      reporter.handle(finished(
        result({ status: 'passed', id: 'a', file: 'tests/auth.e2e.ts', title: ['auth', 'signs in'], attempts: [attempt({ durationMs: 80 })] }),
      ));
      expect(lines).toEqual([]);
      reporter.handle(finished(
        result({ status: 'passed', id: 'b', file: 'tests/auth.e2e.ts', title: ['auth', 'signs out'], attempts: [attempt({ durationMs: 70 })] }),
      ));
      expect(lines).toEqual([' ✓ |chromium| tests/auth.e2e.ts (2 tests) 150ms']);
    });

    it('lists every test under the run\u2019s only file', () => {
      const { lines, output } = capture();
      const reporter = plainReporter({ ...output, raw: () => {} }, true);
      reporter.handle(plan([{ file: 'tests/auth.e2e.ts', tests: 1 }]));
      reporter.handle(finished(
        result({ status: 'passed', file: 'tests/auth.e2e.ts', title: ['auth', 'signs in'], attempts: [attempt({ durationMs: 80 })] }),
      ));
      expect(lines).toEqual([
        ' ✓ |chromium| tests/auth.e2e.ts (1 test) 80ms',
        '   ✓ auth > signs in 80ms',
      ]);
    });

    it('tags a test that ran as an agent other than default, so a persona sweep lists once per agent', () => {
      const { lines, output } = capture();
      const reporter = plainReporter(output);
      reporter.handle(runStarted());
      reporter.handle(plan([{ file: 'tests/checkout.e2e.ts', tests: 3 }]));
      lines.length = 0;
      reporter.handle({ type: 'test-started', testId: 't1', agent: 'default', repeat: 0, title: 'checkout > pays', file: 'tests/checkout.e2e.ts', serialId: undefined, target: 'chromium' });
      reporter.handle({ type: 'test-started', testId: 't1', agent: 'buyer', repeat: 0, title: 'checkout > pays', file: 'tests/checkout.e2e.ts', serialId: undefined, target: 'chromium' });
      reporter.handle({ type: 'test-started', testId: 't1', agent: 'admin', repeat: 0, title: 'checkout > pays', file: 'tests/checkout.e2e.ts', serialId: undefined, target: 'chromium' });
      reporter.handle({ type: 'step', testId: 't1', agent: 'buyer', repeat: 0, target: 'chromium', progress: { phase: 'start', kind: 'agent', api: 'agent.act', label: 'pay' } });
      reporter.handle({ type: 'step', testId: 't1', agent: 'buyer', repeat: 0, target: 'chromium', progress: { phase: 'end', kind: 'agent', api: 'agent.act', label: 'pay', status: 'passed', durationMs: 4_200, modelCalls: 3 } });
      for (const agent of ['default', 'buyer', 'admin']) {
        reporter.handle(finished(result({ status: 'passed', id: 't1', agent, file: 'tests/checkout.e2e.ts', title: ['checkout', 'pays'], attempts: [attempt({ durationMs: 80 })] })));
      }
      expect(lines).toEqual([
        '   ✓ checkout > pays [buyer] > agent.act "pay" 4.20s · 3 model calls',
        '   ✓ |chromium| tests/checkout.e2e.ts > checkout > pays 80ms',
        '   ✓ |chromium| tests/checkout.e2e.ts > checkout > pays [buyer] 80ms',
        '   ✓ |chromium| tests/checkout.e2e.ts > checkout > pays [admin] 80ms',
        ' ✓ |chromium| tests/checkout.e2e.ts (3 tests) 240ms',
      ]);
    });

    it('sums durations across attempts and marks flaky results', () => {
      const { lines, output } = capture();
      const reporter = plainReporter({ ...output, raw: () => {} }, true);
      reporter.handle(plan([{ file: 'tests/a.e2e.ts', tests: 1 }, { file: 'tests/b.e2e.ts', tests: 1 }]));
      reporter.handle(finished(
        result({
          status: 'flaky',
          file: 'tests/a.e2e.ts',
          attempts: [attempt({ durationMs: 100, status: 'failed' }), attempt({ durationMs: 50 })],
        }),
      ));
      expect(lines).toEqual([
        ' ✓ |chromium| tests/a.e2e.ts (1 test | 1 flaky) 150ms',
        '   ✓ suite > case (flaky) 150ms',
      ]);
    });

    it('marks a test that failed as test.fail expected, with the reason and the failure', () => {
      const { lines, output } = capture();
      const reporter = plainReporter({ ...output, raw: () => {} }, true);
      reporter.handle(plan([{ file: 'tests/a.e2e.ts', tests: 1 }]));
      const error = { category: 'test' as const, code: 'ASSERTION_FAILED', message: 'expected 1, got 0\nmore', retryable: false };
      reporter.handle(finished(result({ status: 'passed', file: 'tests/a.e2e.ts', attempts: [attempt({ expectedFailure: { reason: 'known gap', error } })] })));
      expect(lines).toEqual([
        ' ✓ |chromium| tests/a.e2e.ts (1 test) 120ms',
        '   ✓ suite > case (failed as expected) 120ms',
        '     → known gap: ASSERTION_FAILED: expected 1, got 0',
      ]);
    });

    it('prints unfinished files at the end of an interrupted run', () => {
      const { lines, output } = capture();
      const reporter = plainReporter(output);
      reporter.handle(plan([{ file: 'tests/a.e2e.ts', tests: 3 }]));
      reporter.handle(finished(result({ status: 'passed', id: 'a', file: 'tests/a.e2e.ts', title: ['first'] })));
      expect(lines).toEqual(['   ✓ |chromium| tests/a.e2e.ts > first 120ms']);
      reporter.handle(runFinished({ status: 'failed', exitCode: 1 }));
      expect(lines[1]).toBe(' ✓ |chromium| tests/a.e2e.ts (1 test) 120ms');
    });

    it('groups the same file per target, colored by target order', () => {
      const chunks: string[] = [];
      const reporter = new ListReporter({ write: (line) => chunks.push(line) }, { live: false, colors: true });
      reporter.handle(runStarted({ targets: ['chromium', 'firefox'] }));
      reporter.handle(plan([
        { file: 'tests/a.e2e.ts', target: 'chromium', tests: 1 },
        { file: 'tests/a.e2e.ts', target: 'firefox', tests: 1 },
      ]));
      reporter.handle(finished(result({ status: 'passed', target: 'firefox', file: 'tests/a.e2e.ts' })));
      reporter.handle(finished(result({ status: 'passed', target: 'chromium', file: 'tests/a.e2e.ts' })));
      const blocks = chunks.filter((line) => line.includes('tests/a.e2e.ts') && !line.includes(' > '));
      expect(blocks).toHaveLength(2);
      expect(blocks[0]).toContain(' firefox ');
      expect(blocks[1]).toContain(' chromium ');
      expect(blocks[1]).toContain('\u001b[103m');
      expect(blocks[0]).toContain('\u001b[106m');
    });
    it('clips the first error line to the terminal width; the failure section keeps it whole', () => {
      const restore = withTerminalSize({ columns: 40 });
      try {
        const { lines, output } = capture();
        const reporter = plainReporter(output);
        reporter.handle(plan([{ file: 'tests/a.e2e.ts', tests: 1 }]));
        reporter.handle(finished(result({
          status: 'failed',
          file: 'tests/a.e2e.ts',
          title: ['long'],
          attempts: [failedAttempt('e'.repeat(200))],
        })));
        const glance = lines.find((line) => line.includes('→'))!;
        expect(glance.length).toBeLessThanOrEqual(40);
        expect(glance.endsWith('…')).toBe(true);
        reporter.handle(runFinished({ status: 'failed', exitCode: 1 }));
        expect(lines).toContain(`ASSERTION_FAILED: ${'e'.repeat(200)}`);
      } finally {
        restore();
      }
    });
  });

  describe('runner load warning', () => {
    const LOAD: ReportSystemLoad = { workers: 4, cpus: 2, samples: 6, saturatedPercent: 83, peakCpuPercent: 100, peakEventLoopDelayMs: 40 };
    const WARNING = 'runner ran near capacity (CPU 100%; saturated 83% of run), which can cause timeouts and flakes; try lowering workers (currently 4) or sharding';

    function summary(systemLoad: ReportSystemLoad, skippedAfterFailure = false): string[] {
      const { lines, output } = capture();
      const reporter = plainReporter(output);
      reporter.handle(runStarted());
      reporter.handle(plan([{ file: 'tests/a.e2e.ts', tests: 1 }]));
      if (skippedAfterFailure) {
        reporter.handle(finished(
          result({
            status: 'skipped',
            id: 'a',
            file: 'tests/a.e2e.ts',
            title: ['first'],
            attempts: [failedAttempt('boom'), attempt({ id: 'attempt-2', index: 1, status: 'skipped' })],
            skip: { cause: 'explicit', reason: 'feature disabled' },
          }),
        ));
      } else {
        reporter.handle(finished(result({ status: 'passed', id: 'a', file: 'tests/a.e2e.ts', title: ['first'] })));
      }
      reporter.handle(runFinished({ systemLoad }));
      const start = lines.findIndex((line) => line.trimStart().startsWith('Test Files'));
      return lines.slice(start).filter((line) => !line.trimStart().startsWith('Start at') && !line.trimStart().startsWith('Duration'));
    }

    it('prints the load warning as the summary\'s Warnings row only once the load crossed the warning line', () => {
      expect(summary({ ...LOAD, warning: WARNING })).toContain(`   Warnings  ${WARNING}`);
      expect(summary(LOAD).join('\n')).not.toContain('Warnings');
    });

    it('lists the load warning under the skipped-after-failure warning, without repeating the title', () => {
      const rows = summary({ ...LOAD, warning: WARNING }, true);
      const at = rows.indexOf('   Warnings  1 skipped after failure');
      expect(at).toBeGreaterThan(-1);
      expect(rows[at + 1]).toBe(`             ${WARNING}`);
    });
  });

  describe('failed tests section', () => {
    it('lists a retry that skipped itself with the failed attempt’s error and evidence', () => {
      const { lines, output } = capture();
      const reporter = plainReporter(output);
      reporter.handle(runStarted());
      reporter.handle(plan([{ file: 'tests/a.e2e.ts', tests: 1 }]));
      const failed = failedAttempt('original failure');
      failed.failure = { url: 'https://app.test/checkout', candidates: ['button "Pay later"'], screen: 'attempt-1:artifact:0' };
      failed.artifacts = [
        {
          id: 'attempt-1:artifact:0',
          kind: 'log',
          mediaType: 'text/plain',
          path: 'chromium/a/attempt-0/screen.txt',
          redaction: 'complete',
          producer: { kind: 'attempt' },
        },
      ];
      const skipped = attempt({ id: 'attempt-2', index: 1, status: 'skipped' });
      reporter.handle(finished({
        ...result({ status: 'skipped', id: 'a', file: 'tests/a.e2e.ts', title: ['first'], attempts: [failed, skipped] }),
        skip: { cause: 'explicit', reason: 'feature disabled' },
      } as RunEventResult));
      reporter.handle(runFinished({ status: 'passed', exitCode: 0, reportPath: '/project/.e2e/report.json' }));
      expect(lines.join('\n')).toContain(' Skipped After Failure 1 ');
      expect(lines).toContain(' SKIP  |chromium| tests/a.e2e.ts > first');
      expect(lines).toContain('ASSERTION_FAILED: original failure');
      expect(lines).toContain(' ❯ at https://app.test/checkout');
      expect(lines).toContain(' ❯ on screen button "Pay later"');
      expect(lines).toContain(' ❯ screen .e2e/artifacts/chromium/a/attempt-0/screen.txt');
    });

    it('quotes the first app errors under the tally, loopback origins dropped, and counts the rest', () => {
      const { lines, output } = capture();
      const reporter = plainReporter(output);
      const failed = failedAttempt('locator matched 2 nodes');
      const at = (second: number): string => `2026-01-01T00:00:0${second}.000Z`;
      failed.appLog = [
        { source: 'console', level: 'error', text: 'late fallout', at: at(4), step: 0 },
        { source: 'console', level: 'warning', text: 'each child needs a key', at: at(0), step: 0 },
        { source: 'network', level: 'error', text: 'GET http://127.0.0.1:4271/api/me 500', at: at(3), step: 0 },
        { source: 'console', level: 'error', text: 'Error occurred prerendering page "/profile"', at: at(1), step: 0 },
        { source: 'error', level: 'error', text: 'TypeError: x is undefined', at: at(2), step: 0 },
        { source: 'console', level: 'info', text: 'ready', at: at(5), step: 0 },
      ];
      reporter.handle(finished(result({ status: 'failed', attempts: [failed] })));
      reporter.handle(runFinished({ status: 'failed', exitCode: 1 }));
      const app = lines.findIndex((line) => line === ' ❯ app 4 errors, 1 warning logged');
      expect(app).toBeGreaterThan(-1);
      expect(lines.slice(app + 1, app + 5)).toEqual([
        '   × console error: Error occurred prerendering page "/profile"',
        '   × uncaught error: TypeError: x is undefined',
        '   × network error: GET /api/me 500',
        '   1 more app error logged',
      ]);
    });
  });

  describe('failure locations', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'e2e-list-'));

    afterAll(() => rmSync(root, { recursive: true, force: true }));

    it('extracts the first project frame, skipping runner and node_modules frames', () => {
      const stack = [
        'TestError: expect.toContainText failed',
        '    at Object.onTimeout (/elsewhere/runner/src/expect/async.ts:110:11)',
        `    at async poll (${root}/node_modules/lib/poll.js:5:1)`,
        `    at async Object.fn (${root}/tests/login.e2e.ts:28:9)`,
        `    at async mainWork (file:///elsewhere/runner/dist/run/execute.js:316:17)`,
      ].join('\n');
      expect(userFrame(stack, root)).toEqual({
        file: `${root}/tests/login.e2e.ts`,
        line: 28,
        column: 9,
      });
    });

    it('resolves file URLs and strips module-cache query strings', () => {
      const stack = `    at async Object.fn (file://${root}/tests/login.e2e.ts?worker-collect-1:7:3)`;
      expect(userFrame(stack, root)).toEqual({
        file: `${root}/tests/login.e2e.ts`,
        line: 7,
        column: 3,
      });
    });

    it('returns undefined without a stack, root, or matching frame', () => {
      expect(userFrame(undefined, root)).toBeUndefined();
      expect(userFrame('    at async fn (/other/place.ts:1:1)', root)).toBeUndefined();
      expect(userFrame(`    at async fn (${root}/tests/login.e2e.ts:1:1)`, undefined)).toBeUndefined();
    });

  });

  describe('summary', () => {
    it('closes with each failed test after the reporter rows: its file and failing line, else its declaration, the error, and the trace page', () => {
      const thrownAt = (message: string, file: string, line: number): AttemptRecord => {
        const failed = failedAttempt(message);
        failed.error!.source = { file, line, column: 1 };
        return failed;
      };
      const { lines, output } = capture();
      const reporter = plainReporter(output);
      reporter.handle(runStarted());
      reporter.handle(finished(result({
        status: 'failed',
        id: 'a',
        title: ['login', 'welcomes'],
        line: 3,
        attempts: [thrownAt('expected "Welcome"\ngot "Sign in"', 'tests/case.e2e.ts', 9)],
      })));
      reporter.handle(finished(result({
        status: 'timed-out',
        id: 'b',
        title: ['login', 'slow'],
        line: 12,
        attempts: [thrownAt('took too long', 'tests/helpers.ts', 4)],
      })));
      reporter.handle(finished(result({ status: 'passed', id: 'c', title: ['login', 'opens'] })));
      reporter.handle({
        ...runFinished({ status: 'failed', exitCode: 1, reportPath: '.e2e/report.json' }),
        traces: { [resultId('a', 'chromium', 'default', 0)]: '.e2e/results/login-welcomes/trace.md' },
      } as RunEventFact);
      expect(lines.join('\n')).not.toContain('Failed  ');
      reporter.rows([{ label: 'JUnit', text: '.e2e/junit.xml' }]);
      expect(lines.slice(-8)).toEqual([
        '      JUnit  .e2e/junit.xml',
        '',
        '     Failed  × |chromium| tests/case.e2e.ts:9 > login > welcomes',
        '               ASSERTION_FAILED: expected "Welcome"',
        '               trace .e2e/results/login-welcomes/trace.md',
        '             × |chromium| tests/case.e2e.ts:12 > login > slow',
        '               ASSERTION_FAILED: took too long',
        '',
      ]);
    });

    it('lists an interrupted test under its file and excludes it from the failure list', () => {
      const interrupted = capture();
      const cut = plainReporter(interrupted.output);
      cut.handle(plan([{ file: 'tests/a.e2e.ts', tests: 2 }, { file: 'tests/b.e2e.ts', tests: 1 }]));
      cut.handle(finished(result({ status: 'passed', id: 'a', file: 'tests/a.e2e.ts', title: ['done'] })));
      cut.handle(finished(result({ status: 'interrupted', id: 'b', file: 'tests/a.e2e.ts', title: ['cut'] })));
      cut.handle(finished(result({ status: 'passed', id: 'c', file: 'tests/b.e2e.ts' })));
      cut.handle(runFinished({ status: 'interrupted', exitCode: 130, reportPath: '.e2e/report.json' }));
      expect(interrupted.lines).toContain(' ❯ |chromium| tests/a.e2e.ts (2 tests | 1 interrupted) 240ms');
      expect(interrupted.lines).toContain('   × |chromium| tests/a.e2e.ts > cut (interrupted) 120ms');
      expect(interrupted.lines.join('\n')).not.toContain('Failed Tests');
      expect(interrupted.lines).toContain(' Test Files  1 interrupted | 1 passed (2)');
      expect(interrupted.lines).toContain('      Tests  1 interrupted | 2 passed (3)');
    });

    it('counts the tests each filter left out on a Left out row, a test once across targets and repeats, as the filter line counts them', () => {
      const leftOut = (id: string, target: string, filter: string): RunEventResult =>
        ({ ...result({ status: 'skipped', id, target, selected: false, attempts: [] }), skip: { cause: 'filtered', reason: 'unaffected', filter } }) as RunEventResult;
      const { lines, output } = capture();
      const reporter = plainReporter(output);
      reporter.handle(plan([{ file: 'tests/case.e2e.ts', tests: 1 }]));
      reporter.handle(finished(result({ status: 'passed', id: 'kept' })));
      reporter.handle(finished(leftOut('pays', 'chromium', 'areas')));
      reporter.handle(finished(leftOut('pays', 'webkit', 'areas')));
      reporter.handle(finished({ ...leftOut('pays', 'chromium', 'areas'), repeat: 1 }));
      reporter.handle(finished(leftOut('refunds', 'chromium', 'areas')));
      reporter.handle(finished(leftOut('export', 'chromium', 'jev')));
      reporter.handle(finished(result({ status: 'skipped', id: 'slow', selected: false, attempts: [], skipReason: 'carries an excluded tag' })));
      reporter.handle(runFinished({ reportPath: '.e2e/report.json' }));
      expect(lines).toContain('      Tests  1 passed (1)');
      expect(lines).toContain('   Left out  2 by areas, 1 by jev');

      const one = capture();
      const single = plainReporter(one.output);
      single.handle(plan([]));
      single.handle(finished(leftOut('pays', 'chromium', 'areas')));
      single.handle(runFinished({ reportPath: '.e2e/report.json' }));
      expect(one.lines).toContain('   Left out  1 test by areas');
      expect(one.lines).toContain('      Tests  no tests executed');
      expect(one.lines.join('\n')).not.toContain('tests/case.e2e.ts');

      const none = capture();
      const plain = plainReporter(none.output);
      plain.handle(finished(result({ status: 'passed', id: 'kept' })));
      plain.handle(runFinished({ reportPath: '.e2e/report.json' }));
      expect(none.lines.join('\n')).not.toContain('Left out');
    });

    it('starts the clock at plan, so a download narrated before it is not on it', () => {
      vi.useFakeTimers({ now: new Date('2026-09-08T10:00:00.000Z') });
      try {
        const { lines, output } = capture();
        const reporter = plainReporter(output);
        reporter.handle(runStarted());
        reporter.handle({
          type: 'notice',
          target: 'web',
          level: 'info',
          source: { kind: 'prepare', target: 'web' },
          message: 'Downloading missing Playwright browsers (first run): chromium...',
        });
        vi.advanceTimersByTime(15_000);
        const executionStart = new Date();
        reporter.handle(plan([{ file: 'tests/a.e2e.ts', tests: 1 }]));
        vi.advanceTimersByTime(2_000);
        reporter.handle(finished(result({ status: 'passed', file: 'tests/a.e2e.ts' })));
        reporter.handle(runFinished({ reportPath: 'r.json' }));
        expect(lines).toContain(`   Start at  ${executionStart.toTimeString().split(' ')[0]}`);
        expect(lines).toContain('   Duration  2.00s');
      } finally {
        vi.useRealTimers();
      }
    });

    it('counts a run that never reached plan from its launch', () => {
      vi.useFakeTimers({ now: new Date('2026-09-08T10:00:00.000Z') });
      try {
        const { lines, output } = capture();
        const reporter = plainReporter(output);
        const launch = new Date();
        reporter.handle(runStarted());
        vi.advanceTimersByTime(1_500);
        reporter.handle({
          type: 'run-error',
          error: {
            category: 'configuration',
            code: 'NO_TESTS',
            message: 'no test file matched tests/**/*.e2e.ts',
            retryable: false,
            phase: 'collection',
          },
        });
        reporter.handle(runFinished({ status: 'error', exitCode: 2, reportPath: 'r.json' }));
        expect(lines).toContain(`   Start at  ${launch.toTimeString().split(' ')[0]}`);
        expect(lines).toContain('   Duration  1.50s');
      } finally {
        vi.useRealTimers();
      }
    });

    it('names the models the steps reported on the AI row, most calls first, while the header keeps the configuration', () => {
      const { lines, output } = capture();
      const reporter = plainReporter(output);
      reporter.handle(runStarted({ model: 'gateway/openai/gpt-5.6-luna', judge: 'anthropic/claude-sonnet-4.5' }));
      reporter.handle(plan([{ file: 'tests/a.e2e.ts', tests: 2 }]));
      const step = (api: string, model: { provider: string; model: string; calls: number; inputTokens: number; outputTokens: number }) =>
        ({
          id: api,
          index: 0,
          kind: 'agent',
          api,
          label: 'do it',
          status: 'passed',
          startedAt: new Date(0).toISOString(),
          durationMs: 10,
          events: [],
          artifacts: [],
          model,
        }) as unknown as AttemptRecord['steps'][number];
      const acted = step('agent.act', { provider: 'typesafe-ai', model: 'jev', calls: 22, inputTokens: 10_000, outputTokens: 400 });
      const judged = step('agent.assert', { provider: 'anthropic', model: 'claude-sonnet-4.5', calls: 1, inputTokens: 2_000, outputTokens: 0 });
      reporter.handle(finished(result({ status: 'passed', id: 'test-1', title: ['suite', 'acts'], file: 'tests/a.e2e.ts', attempts: [attempt({ steps: [acted] })] })));
      reporter.handle(
        finished(result({ status: 'passed', id: 'test-2', title: ['suite', 'judges'], declarationIndex: 1, file: 'tests/a.e2e.ts', attempts: [attempt({ steps: [judged] })] })),
      );
      reporter.handle(runFinished({ reportPath: 'r.json' }));
      expect(lines[3]).toBe('      model gateway/openai/gpt-5.6-luna · judge anthropic/claude-sonnet-4.5');
      expect(lines).toContain('         AI  12.4k tokens · 23 model calls · typesafe-ai/jev (22 calls) · anthropic/claude-sonnet-4.5 (1 call)');
    });

    it('falls back to the configured label, never `undefined`, when a step reports calls without provenance', () => {
      const { lines, output } = capture();
      const reporter = plainReporter(output);
      reporter.handle(runStarted({ model: 'openai/gpt-5.6-luna-fast' }));
      reporter.handle(plan([{ file: 'tests/a.e2e.ts', tests: 1 }]));
      const step = {
        id: 's',
        index: 0,
        kind: 'agent',
        api: 'agent.act',
        label: 'do it',
        status: 'passed',
        startedAt: new Date(0).toISOString(),
        durationMs: 10,
        events: [],
        artifacts: [],
        model: { calls: 2, inputTokens: 1_000, outputTokens: 100 },
      } as unknown as AttemptRecord['steps'][number];
      reporter.handle(finished(result({ status: 'passed', file: 'tests/a.e2e.ts', attempts: [attempt({ steps: [step] })] })));
      reporter.handle(runFinished({ reportPath: 'r.json' }));
      expect(lines).toContain('         AI  1.1k tokens · 2 model calls · openai/gpt-5.6-luna-fast');
      expect(lines.some((line) => line.includes('undefined'))).toBe(false);
    });

    it('tallies the trace cache under the AI row by step, leaving zero counts out', () => {
      const { lines, output } = capture();
      const reporter = plainReporter(output);
      reporter.handle(runStarted({ model: 'openai/gpt-5.6-luna-fast' }));
      reporter.handle(plan([{ file: 'tests/a.e2e.ts', tests: 1 }]));
      const step = (id: string, cache: object | undefined, calls: number) =>
        ({
          id,
          index: 0,
          kind: 'agent',
          api: 'agent.act',
          label: 'do it',
          status: 'passed',
          startedAt: new Date(0).toISOString(),
          durationMs: 10,
          events: [],
          artifacts: [],
          ...(cache === undefined ? {} : { cache }),
          model: { provider: 'openai', model: 'gpt-5.6-luna-fast', calls, inputTokens: 1_000, outputTokens: 100 },
        }) as unknown as AttemptRecord['steps'][number];
      const steps = [
        step('replayed-1', { mode: 'self-finalized', replayedActions: 3, totalActions: 3 }, 0),
        step('replayed-2', { mode: 'self-finalized', replayedActions: 2, totalActions: 2 }, 0),
        step('handed-off', { mode: 'agent-concluded', reason: 'end-mismatch', replayedActions: 1, totalActions: 3 }, 2),
        step('uncached', undefined, 3),
      ];
      reporter.handle(finished(result({ status: 'passed', file: 'tests/a.e2e.ts', attempts: [attempt({ steps })] })));
      reporter.handle(runFinished({ reportPath: 'r.json' }));
      const ai = lines.findIndex((line) => line.trimStart().startsWith('AI'));
      expect(lines[ai + 1]).toBe('      Cache  2 replayed · 1 handed off');
    });

    const cacheStep = (id: string, write: CacheWrite) =>
      ({
        id,
        index: 0,
        kind: 'agent',
        api: 'agent.act',
        label: 'do it',
        status: 'passed',
        startedAt: new Date(0).toISOString(),
        durationMs: 10,
        events: [],
        artifacts: [],
        cache: { mode: 'missed', reason: 'no-entry', write },
        model: { provider: 'openai', model: 'gpt-5.6-luna-fast', calls: 1, inputTokens: 1_000, outputTokens: 100 },
      }) as unknown as AttemptRecord['steps'][number];

    const cacheRow = (facts: readonly RunEventFact[]) => {
      const { lines, output } = capture();
      const reporter = plainReporter(output);
      reporter.handle(runStarted({ model: 'openai/gpt-5.6-luna-fast' }));
      for (const fact of facts) reporter.handle(fact);
      reporter.handle(runFinished({ reportPath: 'r.json' }));
      return lines.find((line) => line.trimStart().startsWith('Cache'));
    };

    it('counts the steps whose recording was not saved', () => {
      const steps = [
        cacheStep('saved', 'saved'),
        cacheStep('unconfirmed', 'unconfirmed'),
        cacheStep('no-change', 'no-change'),
        cacheStep('not-written', 'not-written'),
      ];
      expect(cacheRow([
        plan([{ file: 'tests/a.e2e.ts', tests: 1 }]),
        finished(result({ status: 'passed', file: 'tests/a.e2e.ts', attempts: [attempt({ steps })] })),
      ])).toBe('      Cache  4 missed · 3 not saved');
    });

    it('counts not saved from the attempt that decided a passing result only', () => {
      expect(cacheRow([
        plan([{ file: 'tests/a.e2e.ts', tests: 2 }]),
        finished(result({
          status: 'flaky',
          file: 'tests/a.e2e.ts',
          attempts: [
            attempt({ status: 'failed', steps: [cacheStep('first', 'unconfirmed')] }),
            attempt({ id: 'attempt-2', index: 1, steps: [cacheStep('retry', 'saved')] }),
          ],
        })),
        finished(result({
          status: 'failed',
          id: 'test-2',
          file: 'tests/a.e2e.ts',
          declarationIndex: 1,
          attempts: [attempt({ status: 'failed', steps: [cacheStep('failed', 'unconfirmed')] })],
        })),
      ])).toBe('      Cache  3 missed');
    });

    it('counts not saved for a serial member from its last attempt only', () => {
      const memberError = { category: 'test' as const, code: 'ASSERTION_FAILED', message: 'check failed', retryable: false };
      expect(cacheRow([
        plan([{ file: 'tests/case.e2e.ts', tests: 1 }]),
        serialGroup('g1', [
          { members: [serialMember('m1', { status: 'failed', steps: [cacheStep('first', 'unconfirmed')] })], error: memberError },
          { members: [serialMember('m1', { steps: [cacheStep('retry', 'saved'), cacheStep('trailing', 'unconfirmed')] })] },
        ], { status: 'flaky' }),
        finished(result({ status: 'flaky', id: 'm1', title: ['wizard', 'step 1'], serialGroupId: 'g1' })),
      ])).toBe('      Cache  3 missed · 1 not saved');
    });

    it('counts not saved for a passing serial member from before a retry that never reached the members', () => {
      const memberError = { category: 'test' as const, code: 'ASSERTION_FAILED', message: 'check failed', retryable: false };
      const launchError = { category: 'infrastructure' as const, code: 'ENGINE_FAILURE', message: 'device lost on retry', retryable: true };
      expect(cacheRow([
        plan([{ file: 'tests/case.e2e.ts', tests: 2 }]),
        serialGroup('g1', [
          {
            members: [serialMember('m1', { steps: [cacheStep('first', 'unconfirmed')] }), serialMember('m2', { status: 'failed', error: memberError })],
            error: memberError,
          },
          { members: [serialMember('m1', { status: 'failed', error: launchError }), serialMember('m2', { status: 'skipped' })], error: launchError },
        ], { status: 'failed' }),
        finished(result({ status: 'passed', id: 'm1', title: ['wizard', 'step 1'], serialGroupId: 'g1' })),
        finished(result({ status: 'failed', id: 'm2', title: ['wizard', 'step 2'], declarationIndex: 1, serialGroupId: 'g1' })),
      ])).toBe('      Cache  1 missed · 1 not saved');
    });

    it('counts not saved from the latest of two passing serial runs', () => {
      const memberError = { category: 'test' as const, code: 'ASSERTION_FAILED', message: 'check failed', retryable: false };
      expect(cacheRow([
        plan([{ file: 'tests/case.e2e.ts', tests: 2 }]),
        serialGroup('g1', [
          { members: [serialMember('m1', { steps: [cacheStep('first', 'unconfirmed')] }), serialMember('m2', { status: 'failed', error: memberError })], error: memberError },
          { members: [serialMember('m1', { steps: [cacheStep('retry', 'saved')] }), serialMember('m2')] },
        ], { status: 'flaky' }),
        finished(result({ status: 'flaky', id: 'm1', title: ['wizard', 'step 1'], serialGroupId: 'g1' })),
        finished(result({ status: 'flaky', id: 'm2', title: ['wizard', 'step 2'], declarationIndex: 1, serialGroupId: 'g1' })),
      ])).toBe('      Cache  2 missed');
    });

    it('adds nothing for a failed serial member that passed in an earlier group attempt', () => {
      const memberError = { category: 'test' as const, code: 'ASSERTION_FAILED', message: 'check failed', retryable: false };
      expect(cacheRow([
        plan([{ file: 'tests/case.e2e.ts', tests: 2 }]),
        serialGroup('g1', [
          { members: [serialMember('m1', { steps: [cacheStep('first', 'unconfirmed')] }), serialMember('m2', { status: 'failed', error: memberError })], error: memberError },
          { members: [serialMember('m1', { status: 'failed', error: memberError, steps: [cacheStep('retry', 'unconfirmed')] }), serialMember('m2', { status: 'skipped' })], error: memberError },
        ], { status: 'failed' }),
        finished(result({ status: 'failed', id: 'm1', title: ['wizard', 'step 1'], serialGroupId: 'g1' })),
        finished(result({ status: 'skipped', id: 'm2', title: ['wizard', 'step 2'], declarationIndex: 1, serialGroupId: 'g1' })),
      ])).toBe('      Cache  2 missed');
    });

    it('names the interrupt from run-finished alone when the host aborted without the event', () => {
      const { lines, output } = capture();
      plainReporter(output).handle(runFinished({ status: 'interrupted', exitCode: 130 }));
      expect(lines).toContain(' Test Files  none started (interrupted)');
      expect(lines).toContain('      Tests  none executed (interrupted)');
    });

    it('keeps the counters of a run interrupted after its plan arrived', () => {
      const { lines, output } = capture();
      const reporter = plainReporter(output);
      reporter.handle(plan([{ file: 'tests/a.e2e.ts', tests: 3 }]));
      reporter.handle(finished(result({ status: 'passed', id: 'a', file: 'tests/a.e2e.ts', title: ['first'] })));
      reporter.handle({ type: 'run-interrupted', mode: 'graceful' });
      reporter.handle(runFinished({ status: 'interrupted', exitCode: 130 }));
      expect(lines).toContain('interrupted: stopping the running test and tearing down (interrupt again to force)');
      expect(lines).toContain('      Tests  1 passed (3)');
      expect(lines.join('\n')).not.toContain('(interrupted)');
    });
  });

  describe('setup steps', () => {
    it('prints each process once it is ready and splits startup out of the duration, counting time two start at once only once', () => {
      vi.useFakeTimers();
      try {
        const { lines, output } = capture();
        const reporter = plainReporter(output);
        const compose = { kind: 'service', name: 'compose', label: 'service "compose"' } as const;
        const mail = { kind: 'service', name: 'mail', label: 'service "mail"' } as const;
        const app = { kind: 'service', name: 'app', label: 'service "app"' } as const;
        reporter.handle(runStarted());
        reporter.handle({ type: 'setup', step: compose, state: 'started' });
        vi.advanceTimersByTime(10_000);
        reporter.handle({ type: 'setup', step: mail, state: 'started' });
        vi.advanceTimersByTime(5_000);
        reporter.handle({ type: 'setup', step: mail, state: 'finished', durationMs: 5_000 });
        vi.advanceTimersByTime(26_200);
        reporter.handle({ type: 'setup', step: compose, state: 'finished', durationMs: 41_200 });
        vi.advanceTimersByTime(7_000);
        reporter.handle({ type: 'setup', step: app, state: 'started' });
        vi.advanceTimersByTime(1_800);
        reporter.handle({ type: 'setup', step: app, state: 'finished', durationMs: 1_800 });
        reporter.handle(runFinished({ reportPath: 'r.json' }));
        expect(lines).toContain(' service mail  ready 5.00s');
        expect(lines).toContain(' service compose  ready 41.20s');
        expect(lines).toContain(' service app  ready 1.80s');
        expect(lines.find((line) => line.includes('Duration'))).toMatch(/^   Duration  \S+ \(startup 43\.00s\)$/);
      } finally {
        vi.useRealTimers();
      }
    });

    it('prints a filter step that narrated or timed out, and names the one an interrupt cuts', () => {
      const outcome = 'timed-out';
      const { lines, output } = capture();
      const reporter = plainReporter(output);
      reporter.handle(runStarted());
      const silent = { kind: 'filter', name: 'silent' } as const;
      reporter.handle({ type: 'setup', step: silent, state: 'started' });
      reporter.handle({ type: 'setup', step: silent, state: 'finished', durationMs: 300, outcome });
      const jev = { kind: 'filter', name: 'jev' } as const;
      reporter.handle({ type: 'setup', step: jev, state: 'started' });
      reporter.handle({ type: 'notice', target: 'filter', level: 'info', source: { kind: 'filter', name: 'jev' }, message: 'asking Jev about 4 tests in tests/todos.e2e.ts' });
      reporter.handle({ type: 'setup', step: jev, state: 'finished', durationMs: 1_200 });
      const areas = { kind: 'filter', name: 'areas' } as const;
      reporter.handle({ type: 'setup', step: areas, state: 'started' });
      reporter.handle({ type: 'notice', target: 'filter', level: 'info', source: { kind: 'filter', name: 'areas' }, message: 'asking the model about 3 tests' });
      reporter.handle({ type: 'setup', step: areas, state: 'finished', durationMs: 302, outcome });
      reporter.handle({ type: 'notice', target: 'filter', level: 'warning', source: { kind: 'filter', name: 'areas' }, message: 'did not finish within 5 minutes, so it leaves nothing out' });
      reporter.handle({ type: 'setup', step: { kind: 'filter', name: 'slow' }, state: 'started' });
      reporter.handle({ type: 'run-interrupted', mode: 'graceful' });
      reporter.handle(runFinished({ status: 'interrupted', exitCode: 130 }));
      expect(lines.filter((line) => /jev|areas|silent|slow/u.test(line))).toEqual([
        ' filter  × silent  timed out 300ms',
        ' filter  jev  asking Jev about 4 tests in tests/todos.e2e.ts',
        ' filter  jev  done 1.20s',
        ' filter  areas  asking the model about 3 tests',
        ' filter  × areas  timed out 302ms',
        ' warn    areas  did not finish within 5 minutes, so it leaves nothing out',
        'interrupted while running filter "slow": tearing down (interrupt again to force)',
      ]);
    });

    it('colors the label column and the state of each setup row and notice', () => {
      const lines: string[] = [];
      const reporter = new ListReporter({ write: (line) => lines.push(line) }, { live: false, colors: true });
      const app = { kind: 'service', name: 'app', label: 'service "app"' } as const;
      const areas = { kind: 'filter', name: 'areas' } as const;
      const web = { kind: 'prepare', target: 'web', engine: 'playwright' } as const;
      const collect = { kind: 'collect' } as const;

      reporter.handle({ type: 'setup', step: app, state: 'started' });
      reporter.handle({ type: 'notice', target: 'service', level: 'info', source: { kind: 'service', name: 'app' }, message: 'listening at http://127.0.0.1:4271/' });
      reporter.handle({ type: 'setup', step: app, state: 'finished', durationMs: 92 });
      reporter.handle({ type: 'setup', step: areas, state: 'started' });
      reporter.handle({ type: 'notice', target: 'filter', level: 'info', source: { kind: 'filter' }, message: 'judging 2 files changed since 4f73721' });
      reporter.handle({ type: 'setup', step: areas, state: 'finished', durationMs: 302, outcome: 'timed-out' });
      reporter.handle({ type: 'notice', target: 'filter', level: 'warning', source: { kind: 'filter', name: 'areas' }, message: 'did not finish within 5 minutes' });
      reporter.handle({ type: 'setup', step: web, state: 'started' });
      reporter.handle({ type: 'notice', target: 'web', level: 'info', source: { kind: 'prepare', target: 'web' }, message: 'Downloading chromium...' });
      reporter.handle({ type: 'setup', step: web, state: 'finished', durationMs: 13_200 });
      reporter.handle({ type: 'setup', step: collect, state: 'started' });
      reporter.handle({ type: 'setup', step: collect, state: 'finished', durationMs: 310 });
      reporter.handle({ type: 'notice', target: 'collect', level: 'warning', source: { kind: 'collect' }, message: 'skipped tests/broken.e2e.ts' });
      reporter.handle({ type: 'notice', target: 'web', level: 'info', source: { kind: 'worker', target: 'web' }, message: 'worker 1: watch live at https://live.example' });

      expect(lines).toEqual([
        ' \u001b[2mservice \u001b[22mapp  \u001b[2mlistening at http://127.0.0.1:4271/\u001b[22m',
        ' \u001b[2mservice \u001b[22mapp  \u001b[2mready 92ms\u001b[22m',
        ' \u001b[2mfilter  \u001b[22mjudging 2 files changed since 4f73721',
        ' \u001b[2mfilter  \u001b[22m\u001b[33m×\u001b[39m areas  \u001b[33mtimed out 302ms\u001b[39m',
        ' \u001b[33mwarn    \u001b[39mareas  \u001b[33mdid not finish within 5 minutes\u001b[39m',
        ' \u001b[2mprepare \u001b[22mDownloading chromium...',
        ' \u001b[2mprepare \u001b[22mplaywright for web  \u001b[2mprepared 13.20s\u001b[22m',
        ' \u001b[33mwarn    \u001b[39m\u001b[33mskipped tests/broken.e2e.ts\u001b[39m',
        ' \u001b[2minfo    \u001b[22mworker 1: watch live at https://live.example',
      ]);
    });

    it('prints a provisioning step only when it narrated, and no collection that stayed silent', () => {
      const { lines, output } = capture();
      const reporter = plainReporter(output);
      reporter.handle(runStarted());
      reporter.handle({ type: 'setup', step: { kind: 'collect' }, state: 'started' });
      reporter.handle({ type: 'setup', step: { kind: 'collect' }, state: 'finished', durationMs: 310 });
      const prepare = { kind: 'prepare', target: 'web', engine: 'playwright' } as const;
      reporter.handle({ type: 'setup', step: prepare, state: 'started' });
      reporter.handle({ type: 'setup', step: prepare, state: 'finished', durationMs: 2 });
      reporter.handle({ type: 'setup', step: prepare, state: 'started' });
      reporter.handle({ type: 'notice', target: 'web', level: 'info', source: { kind: 'prepare', target: 'web' }, message: 'Downloading missing Playwright browsers (first run): chromium...' });
      reporter.handle({ type: 'setup', step: prepare, state: 'finished', durationMs: 13_200 });
      reporter.handle(runFinished({ reportPath: 'r.json' }));
      expect(lines.filter((line) => line.includes('collected'))).toEqual([]);
      expect(lines.filter((line) => line.includes('prepared'))).toEqual([
        ' prepare playwright for web  prepared 13.20s',
      ]);
      expect(lines.find((line) => line.includes('Duration'))).not.toContain('startup');
    });

    it('keeps each step that runs at once, so an engine provisioning beside services prints only its own narration and an interrupt names them all', () => {
      const { lines, output } = capture();
      const reporter = plainReporter(output);
      reporter.handle(runStarted());
      const web = { kind: 'prepare', target: 'web', engine: 'playwright' } as const;
      const android = { kind: 'prepare', target: 'android', engine: 'mobile' } as const;
      const compose = { kind: 'service', name: 'compose', label: 'service "compose"' } as const;
      const db = { kind: 'service', name: 'db', label: 'service "db"' } as const;
      reporter.handle({ type: 'setup', step: web, state: 'started' });
      reporter.handle({ type: 'setup', step: compose, state: 'started' });
      reporter.handle({ type: 'notice', target: 'web', level: 'info', source: { kind: 'prepare', target: 'web' }, message: 'Downloading missing Playwright browsers (first run): chromium...' });
      reporter.handle({ type: 'setup', step: compose, state: 'finished', durationMs: 900 });
      reporter.handle({ type: 'setup', step: android, state: 'started' });
      reporter.handle({ type: 'setup', step: db, state: 'started' });
      reporter.handle({ type: 'notice', target: 'service', level: 'info', source: { kind: 'service', name: 'db' }, message: 'reusing the process already serving http://127.0.0.1:5432/' });
      reporter.handle({ type: 'setup', step: web, state: 'finished', durationMs: 13_200 });
      reporter.handle({ type: 'setup', step: android, state: 'finished', durationMs: 4 });
      reporter.handle({ type: 'setup', step: android, state: 'started' });
      reporter.handle({ type: 'run-interrupted', mode: 'graceful' });
      expect(lines.filter((line) => /^( service | prepare |interrupted)/u.test(line))).toEqual([
        ' prepare Downloading missing Playwright browsers (first run): chromium...',
        ' service compose  ready 900ms',
        ' service db  reusing the process already serving http://127.0.0.1:5432/',
        ' prepare playwright for web  prepared 13.20s',
        'interrupted while starting service "db" and preparing mobile engine for target "android": tearing down (interrupt again to force)',
      ]);
    });

    it('takes down a setup step that failed with a run error, so an interrupt after it does not name it', () => {
      const chunks: string[] = [];
      const lines: string[] = [];
      const reporter = plainReporter({ write: (line) => lines.push(line), raw: (text) => chunks.push(text) }, true);
      reporter.handle(runStarted());
      const app = { kind: 'service', name: 'app', label: 'service "app"' } as const;
      reporter.handle({ type: 'setup', step: app, state: 'started' });
      expect(chunks.at(-1)).toContain('starting service "app"');
      reporter.handle({ type: 'run-error', error: { category: 'infrastructure', code: 'APP_UNREACHABLE', message: 'service "app" exited with code 1', retryable: false, phase: 'launch' } });
      expect(chunks.at(-1)).not.toContain('starting');
      reporter.handle({ type: 'run-interrupted', mode: 'graceful' });
      expect(lines.join('\n')).not.toContain('interrupted while starting');
    });

    it.each([false, true])('leaves one blank line between setup rows or a worker notice and the first test, and none extra after a silent setup, live=%s', (live) => {
      const planned = plan([{ file: 'tests/case.e2e.ts', tests: 1 }]);
      const run = (beforeTest: (reporter: ListReporter) => void) => {
        const lines: string[] = [];
        const reporter = plainReporter({ write: (line) => lines.push(line), raw: () => undefined }, live);
        reporter.handle(runStarted());
        beforeTest(reporter);
        reporter.handle(testStarted('a', 'alpha', 'chromium'));
        reporter.handle(finished(result({ status: 'passed', id: 'a', title: ['alpha'] })));
        reporter.handle(runFinished());
        return lines.slice(3, lines.findIndex((line) => line.startsWith(' Test Files')));
      };
      const rows = live
        ? [' ✓ |chromium| tests/case.e2e.ts (1 test) 120ms', '   ✓ alpha 120ms']
        : ['   ✓ |chromium| tests/case.e2e.ts > alpha 120ms', ' ✓ |chromium| tests/case.e2e.ts (1 test) 120ms'];

      const afterService = run((reporter) => {
        serviceReady(reporter);
        reporter.handle(planned);
      });
      expect(afterService).toEqual(['', ' service app  ready 900ms', '', ...rows, '']);

      const afterWorkerNotice = run((reporter) => {
        reporter.handle(planned);
        workerNotice(reporter);
      });
      expect(afterWorkerNotice).toEqual(['', ' info    worker 1: watch live at https://live.example', '', ...rows, '']);

      expect(run((reporter) => reporter.handle(planned))).toEqual(['', ...rows, '']);
    });
  });

  describe('serial groups', () => {
    const memberError = {
      category: 'test' as const,
      code: 'ASSERTION_FAILED',
      message: 'plan step failed',
      retryable: false,
    };

    it('reads each member\u2019s duration, usage, and error from the group, which arrives first', () => {
      const { lines, output } = capture();
      const reporter = plainReporter(output);
      reporter.handle(plan([{ file: 'tests/case.e2e.ts', tests: 2 }]));
      const step = { events: [], model: { provider: 'typesafe-ai', model: 'jev', calls: 1, inputTokens: 600, outputTokens: 400 } } as never;
      reporter.handle(serialGroup('g1', [
        { members: [serialMember('m1', { durationMs: 300, steps: [step] }), serialMember('m2', { status: 'failed', durationMs: 200, error: memberError })], error: memberError },
        { members: [serialMember('m1', { durationMs: 100 }), serialMember('m2', { status: 'failed', durationMs: 50, error: memberError })], error: memberError },
      ], { status: 'failed' }));
      expect(lines).toEqual([]);
      reporter.handle(finished(result({ status: 'passed', id: 'm1', title: ['wizard', 'step 1'], serialGroupId: 'g1' })));
      expect(lines).toEqual(['   ✓ |chromium| tests/case.e2e.ts > wizard > step 1 400ms ai 1.0k tokens']);
      reporter.handle(finished(result({ status: 'failed', id: 'm2', title: ['wizard', 'step 2'], declarationIndex: 1, serialGroupId: 'g1' })));
      expect(lines).toEqual([
        '   ✓ |chromium| tests/case.e2e.ts > wizard > step 1 400ms ai 1.0k tokens',
        '   × |chromium| tests/case.e2e.ts > wizard > step 2 250ms',
        '     → plan step failed',
        ' ❯ |chromium| tests/case.e2e.ts (2 tests | 1 failed) 650ms ai 1.0k tokens',
      ]);
      reporter.handle(runFinished({ status: 'failed', exitCode: 1 }));
      expect(lines).toContain('ASSERTION_FAILED: plan step failed');
      expect(lines.find((line) => line.trimStart().startsWith('AI'))).toContain('1.0k tokens · 1 model calls · typesafe-ai/jev');
    });

    it('tallies the models serial members reported on the AI row beside an ordinary result’s', () => {
      const { lines, output } = capture();
      const reporter = plainReporter(output);
      reporter.handle(runStarted({ model: 'openai/gpt-5.6-luna-fast' }));
      reporter.handle(plan([{ file: 'tests/case.e2e.ts', tests: 3 }]));
      const step = (provider: string, model: string, calls: number) =>
        ({ events: [], model: { provider, model, calls, inputTokens: 500, outputTokens: 100 } }) as never;
      reporter.handle(serialGroup('g1', [
        { members: [serialMember('m1', { steps: [step('typesafe-ai', 'jev', 2)] }), serialMember('m2', { steps: [step('openai', 'gpt-5.6-luna-fast', 1)] })] },
      ]));
      reporter.handle(finished(result({ status: 'passed', id: 'm1', title: ['wizard', 'step 1'], serialGroupId: 'g1' })));
      reporter.handle(finished(result({ status: 'passed', id: 'm2', title: ['wizard', 'step 2'], declarationIndex: 1, serialGroupId: 'g1' })));
      reporter.handle(finished(result({ status: 'passed', id: 't3', title: ['suite', 'case'], declarationIndex: 2, attempts: [attempt({ steps: [step('typesafe-ai', 'jev', 1)] })] })));
      reporter.handle(runFinished({ reportPath: 'r.json' }));
      expect(lines.find((line) => line.trimStart().startsWith('AI'))).toBe(
        '         AI  1.8k tokens · 4 model calls · typesafe-ai/jev (3 calls) · openai/gpt-5.6-luna-fast (1 call)',
      );
    });

    it('falls back to the attempt error for a member the group never reached', () => {
      const { lines, output } = capture();
      const reporter = plainReporter(output);
      reporter.handle(plan([{ file: 'tests/case.e2e.ts', tests: 1 }]));
      const launchError = { ...memberError, category: 'infrastructure' as const, code: 'LAUNCH_FAILED', message: 'no browser' };
      reporter.handle(serialGroup('g2', [{ members: [serialMember('m1', { status: 'skipped', durationMs: 0 })], error: launchError }], { status: 'failed' }));
      reporter.handle(finished(result({ status: 'failed', id: 'm1', title: ['wizard', 'step 1'], serialGroupId: 'g2' })));
      expect(lines).toContain('     → no browser');
    });

    it('names the group recording under a failed member, since members carry no attempts', () => {
      const { lines, output } = capture();
      const reporter = plainReporter(output);
      reporter.handle(runStarted());
      reporter.handle(plan([{ file: 'tests/case.e2e.ts', tests: 2 }]));
      const group = serialGroup(
        'g3',
        [{ members: [serialMember('m1'), serialMember('m2', { status: 'failed', error: memberError })], error: memberError }],
        { status: 'failed' },
      );
      if (group.type !== 'serial-group') throw new Error('serial group event expected');
      group.group.attempts[0]!.artifacts.push({
        id: 'group-attempt-0:artifact:0',
        kind: 'video',
        mediaType: 'video/webm',
        path: 'chromium/wizard/attempt-0/video/video.webm',
        startedAt: new Date(0).toISOString(),
        redaction: 'incomplete',
        producer: { kind: 'attempt' },
      });
      reporter.handle(group);
      reporter.handle(finished(result({ status: 'passed', id: 'm1', title: ['wizard', 'step 1'], serialGroupId: 'g3' })));
      reporter.handle(finished(result({ status: 'failed', id: 'm2', title: ['wizard', 'step 2'], declarationIndex: 1, serialGroupId: 'g3' })));
      reporter.handle(runFinished({ status: 'failed', exitCode: 1 }));
      expect(lines).toContain(' ❯ video .e2e/artifacts/chromium/wizard/attempt-0/video/video.webm');
    });

    it('keeps a serial member\u2019s steps from earlier group attempts when it starts again', () => {
      const lines: string[] = [];
      const output = { write: (line: string) => lines.push(line.replace(ANSI_PATTERN, '')), raw: () => {} };
      const reporter = plainReporter(output, true);
      reporter.handle(plan([{ file: 'tests/case.e2e.ts', tests: 1 }]));
      const end = (status: 'passed' | 'failed') =>
        reporter.handle({
          type: 'step',
          testId: 'm1',
          agent: 'default',
          repeat: 0,
          target: 'chromium',
          progress: { phase: 'end', kind: 'agent', api: 'agent.act', label: 'fill the form', status, durationMs: 4_200, modelCalls: 3 },
        });
      reporter.handle(testStarted('m1', 'step 1', 'chromium', 'tests/case.e2e.ts', 'wizard'));
      end('failed');
      reporter.handle(testStarted('m1', 'step 1', 'chromium', 'tests/case.e2e.ts', 'wizard'));
      end('passed');
      reporter.handle(serialGroup('g1', [
        { members: [serialMember('m1', { status: 'failed', durationMs: 200 })], error: { code: 'E', category: 'test', message: 'boom' } as never },
        { members: [serialMember('m1', { durationMs: 100 })] },
      ]));
      reporter.handle(finished(result({ status: 'flaky', id: 'm1', title: ['wizard', 'step 1'], serialGroupId: 'g1' })));
      expect(lines).toEqual([
        ' ✓ |chromium| tests/case.e2e.ts (1 test | 1 flaky) 300ms',
        '   ✓ wizard > step 1 (flaky) 300ms',
        '     × agent.act "fill the form" 4.20s · 3 model calls failed',
        '     ✓ agent.act "fill the form" 4.20s · 3 model calls',
      ]);
    });

    it('shows one serial member at a time in the live window and follows each member\u2019s steps', () => {
      const chunks: string[] = [];
      const output = { write: (line: string) => chunks.push(`${line}\n`), raw: (text: string) => chunks.push(text) };
      const reporter = plainReporter(output, true);
      reporter.handle(runStarted());
      reporter.handle(plan([{ file: 'tests/case.e2e.ts', tests: 2 }]));
      reporter.handle(testStarted('m1', 'step 1', 'chromium', 'tests/case.e2e.ts', 'wizard'));
      reporter.handle({ type: 'step', testId: 'm1', agent: 'default', repeat: 0, target: 'chromium', progress: { phase: 'start', kind: 'locator', api: 'app.open', label: '/wizard' } });
      expect(chunks.at(-1)).toContain('step 1');
      reporter.handle(testStarted('m2', 'step 2', 'chromium', 'tests/case.e2e.ts', 'wizard'));
      reporter.handle({ type: 'step', testId: 'm2', agent: 'default', repeat: 0, target: 'chromium', progress: { phase: 'start', kind: 'locator', api: 'locator.fill', label: 'Plan' } });
      const window = chunks.at(-1)!;
      expect(window).toContain('step 2');
      expect(window).toContain('locator.fill "Plan"');
      expect(window).not.toContain('step 1');
      expect(window).not.toContain('app.open');
    });
    it.each([
      ['repeat', { agent: 'default', repeat: 1 }],
      ['agent', { agent: 'second', repeat: 0 }],
    ])('keeps a serial member in the live window while another %s of its group starts', (_what, other) => {
      const chunks: string[] = [];
      const output = { write: (line: string) => chunks.push(`${line}\n`), raw: (text: string) => chunks.push(text) };
      const reporter = plainReporter(output, true);
      reporter.handle(runStarted());
      reporter.handle(plan([{ file: 'tests/case.e2e.ts', tests: 2 }]));
      reporter.handle(testStarted('m1', 'step 1', 'chromium', 'tests/case.e2e.ts', 'wizard'));
      reporter.handle({ type: 'test-started', testId: 'm1', ...other, title: 'step 1 again', file: 'tests/case.e2e.ts', serialId: 'wizard', target: 'chromium' });
      const window = chunks.at(-1)!;
      expect(window).toContain('step 1 again');
      expect(window.replaceAll('step 1 again', '')).toContain('step 1');
    });
  });

  describe('step streaming', () => {
    function agentStep(phase: 'start' | 'end', label: string, status: 'passed' | 'failed' = 'passed') {
      return phase === 'start'
        ? { phase: 'start' as const, kind: 'agent' as const, api: 'agent.act', label }
        : {
            phase: 'end' as const,
            kind: 'agent' as const,
            api: 'agent.act',
            label,
            status,
            durationMs: 4_200,
            modelCalls: 3,
          };
    }

    it('without a live window, prints finished agent steps at once with their test, then the test and its file', () => {
      const { lines, output } = capture();
      const reporter = plainReporter(output);
      reporter.handle(plan([{ file: 'tests/flow.e2e.ts', tests: 1 }]));
      reporter.handle(testStarted('t1', 'checkout', 'chromium', 'tests/flow.e2e.ts'));
      reporter.handle({ type: 'step', testId: 't1', agent: 'default', repeat: 0, target: 'chromium', progress: agentStep('start', 'add to cart') });
      reporter.handle({ type: 'step', testId: 't1', agent: 'default', repeat: 0, target: 'chromium', progress: agentStep('end', 'add to cart') });
      reporter.handle({ type: 'step', testId: 't1', agent: 'default', repeat: 0, target: 'chromium', progress: agentStep('start', 'pay') });
      reporter.handle({ type: 'step', testId: 't1', agent: 'default', repeat: 0, target: 'chromium', progress: agentStep('end', 'pay', 'failed') });
      reporter.handle(finished(result({
        status: 'failed',
        id: 't1',
        file: 'tests/flow.e2e.ts',
        title: ['checkout'],
        attempts: [failedAttempt('pay step failed')],
      })));
      expect(lines).toEqual([
        '   ✓ checkout > agent.act "add to cart" 4.20s · 3 model calls',
        '   × checkout > agent.act "pay" 4.20s · 3 model calls failed',
        '   × |chromium| tests/flow.e2e.ts > checkout 120ms',
        '     → pay step failed',
        ' ❯ |chromium| tests/flow.e2e.ts (1 test | 1 failed) 120ms',
      ]);
    });

    it('with a live window, holds finished agent steps and nests them under their test in the block', () => {
      const lines: string[] = [];
      const output = { write: (line: string) => lines.push(line.replace(ANSI_PATTERN, '')), raw: () => {} };
      const reporter = plainReporter(output, true);
      reporter.handle(plan([{ file: 'tests/flow.e2e.ts', tests: 2 }]));
      reporter.handle(testStarted('t1', 'checkout', 'chromium', 'tests/flow.e2e.ts'));
      reporter.handle({ type: 'step', testId: 't1', agent: 'default', repeat: 0, target: 'chromium', progress: agentStep('start', 'add to cart') });
      reporter.handle({ type: 'step', testId: 't1', agent: 'default', repeat: 0, target: 'chromium', progress: agentStep('end', 'add to cart') });
      reporter.handle({ type: 'step', testId: 't1', agent: 'default', repeat: 0, target: 'chromium', progress: agentStep('start', 'pay') });
      reporter.handle({ type: 'step', testId: 't1', agent: 'default', repeat: 0, target: 'chromium', progress: agentStep('end', 'pay', 'failed') });
      expect(lines).toEqual([]);
      reporter.handle(finished(result({
        status: 'failed',
        id: 't1',
        file: 'tests/flow.e2e.ts',
        title: ['checkout'],
        declarationIndex: 0,
        attempts: [failedAttempt('pay step failed')],
      })));
      reporter.handle(testStarted('t2', 'refund', 'chromium', 'tests/flow.e2e.ts'));
      reporter.handle({ type: 'step', testId: 't2', agent: 'default', repeat: 0, target: 'chromium', progress: agentStep('start', 'refund order') });
      reporter.handle({ type: 'step', testId: 't2', agent: 'default', repeat: 0, target: 'chromium', progress: agentStep('end', 'refund order') });
      reporter.handle(finished(result({ status: 'passed', id: 't2', file: 'tests/flow.e2e.ts', title: ['refund'], declarationIndex: 1 })));
      expect(lines).toEqual([
        ' ❯ |chromium| tests/flow.e2e.ts (2 tests | 1 failed) 240ms',
        '   × checkout 120ms',
        '     → pay step failed',
        '     ✓ agent.act "add to cart" 4.20s · 3 model calls',
        '     × agent.act "pay" 4.20s · 3 model calls failed',
        '   ✓ refund 120ms',
        '     ✓ agent.act "refund order" 4.20s · 3 model calls',
      ]);
    });

    it('clips a step label to its 72-column budget by column without a live window, whatever the terminal width', () => {
      const restore = withTerminalSize({ columns: 60 });
      try {
        const { lines, output } = capture();
        const reporter = plainReporter(output);
        reporter.handle(plan([{ file: 'tests/flow.e2e.ts', tests: 1 }]));
        reporter.handle(testStarted('t1', 'checkout', 'chromium', 'tests/flow.e2e.ts'));
        const label = '日'.repeat(40);
        reporter.handle({ type: 'step', testId: 't1', agent: 'default', repeat: 0, target: 'chromium', progress: agentStep('start', label) });
        reporter.handle({ type: 'step', testId: 't1', agent: 'default', repeat: 0, target: 'chromium', progress: agentStep('end', label) });
        const clipped = `${'日'.repeat(35)}…`;
        expect(lines.at(-1)).toBe(`   ✓ checkout > agent.act "${clipped}" 4.20s · 3 model calls`);
        expect(visibleWidth(clipped)).toBe(71);
      } finally {
        restore();
      }
    });

    it('says on the step line that a truncated recording did not replay, and names no other miss or hand-off', () => {
      const { lines, output } = capture();
      const reporter = plainReporter(output);
      reporter.handle(plan([{ file: 'tests/flow.e2e.ts', tests: 1 }]));
      reporter.handle(testStarted('t1', 'checkout', 'chromium', 'tests/flow.e2e.ts'));
      const end = (cache: { mode: 'missed' | 'agent-concluded'; reason: 'truncated' | 'wrong-context' | 'invalid-entry' | 'no-entry' | 'retry' | 'gap' }) =>
        reporter.handle({
          type: 'step', testId: 't1', agent: 'default', repeat: 0, target: 'chromium',
          progress: { phase: 'end', kind: 'agent', api: 'agent.act', label: 'pay', status: 'passed', durationMs: 4_200, modelCalls: 3, cache },
        });
      end({ mode: 'missed', reason: 'truncated' });
      for (const reason of ['wrong-context', 'invalid-entry', 'no-entry', 'retry'] as const) end({ mode: 'missed', reason });
      end({ mode: 'agent-concluded', reason: 'gap' });
      expect(lines).toEqual([
        '   ✓ checkout > agent.act "pay" 4.20s · 3 model calls · not replayed: truncated',
        ...Array.from({ length: 5 }, () => '   ✓ checkout > agent.act "pay" 4.20s · 3 model calls'),
      ]);
    });

    it('drops the model calls before the notice on a row too narrow for both', () => {
      const plain = picocolors.createColors(false);
      const step = { api: 'agent.act', label: 'Add a note to the first row of the table', kind: 'agent', actor: undefined } as const;
      const outcome = { status: 'passed', durationMs: 9_410, modelCalls: 3, cache: { mode: 'missed', reason: 'truncated' } } as const;
      const narrow = stepLine(plain, { ...step, outcome }, { maxWidth: 71 });
      expect(narrow).toBe('✓ agent.act "Add a note to the first …" 9.41s · not replayed: truncated');
      expect(visibleWidth(narrow)).toBeLessThanOrEqual(71);
      expect(stepLine(plain, { ...step, outcome }, { maxWidth: 120 })).toBe('✓ agent.act "Add a note to the first row of the table" 9.41s · 3 model calls · not replayed: truncated');
    });
  });

  describe('live window', () => {
    function liveCapture() {
      const chunks: string[] = [];
      const lines: string[] = [];
      return {
        chunks,
        lines,
        output: {
          write: (line: string) => {
            lines.push(line.replace(ANSI_PATTERN, ''));
            chunks.push(`${line}\n`);
          },
          raw: (text: string) => chunks.push(text),
        },
      };
    }

    it('keeps an agent step running after a step nested in it ends, and routes each step its own progress', () => {
      const { chunks, output } = liveCapture();
      const reporter = plainReporter(output, true);
      reporter.handle(runStarted());
      reporter.handle(plan([{ file: 'tests/case.e2e.ts', tests: 1 }]));
      reporter.handle(testStarted('t1', 'pays', 'chromium'));
      const step = (stepId: string, progress: object) =>
        reporter.handle({
          type: 'step',
          testId: 't1',
          agent: 'default',
          repeat: 0,
          target: 'chromium',
          progress: { ...progress, identity: { attemptId: 'a1', attemptIndex: 0, stepId, stepIndex: Number(stepId.slice(1)) } },
        } as never);
      const shown = () => chunks.at(-1)!.replace(ANSI_PATTERN, '');
      step('s0', { phase: 'start', kind: 'agent', api: 'agent.act', label: 'pay' });
      step('s1', { phase: 'start', kind: 'locator', api: 'screen.screenshot', label: 'after tap' });
      expect(shown()).toContain('screen.screenshot "after tap"');
      step('s0', { phase: 'activity', api: 'agent.act', activity: 'observe' });
      step('s1', { phase: 'end', kind: 'locator', api: 'screen.screenshot', label: 'after tap', status: 'passed', durationMs: 5, modelCalls: 0 });
      expect(shown()).toContain('agent.act "pay"');
      expect(shown()).toContain('Observing');
      step('s0', { phase: 'activity', api: 'agent.act', activity: 'action' });
      step('s0', { phase: 'event', api: 'agent.act', event: { kind: 'engine', name: 'tool:tap', detail: 'tap button "Pay"', startedAt: new Date(0).toISOString(), durationMs: 27, status: 'passed' } });
      step('s0', { phase: 'activity', api: 'agent.act', activity: 'action' });
      expect(shown()).toContain('agent.act "pay"');
      expect(shown()).toContain('tap button "Pay"');
      expect(shown()).toContain('Acting');
      step('s0', { phase: 'event', api: 'agent.act', event: { kind: 'network', detail: 'GET /api/cart 200', startedAt: new Date(0).toISOString(), durationMs: 12, status: 'passed', network: { method: 'GET', url: '/api/cart', status: 200 } } });
      expect(shown()).toContain('Acting');
      expect(shown()).not.toContain('screen.screenshot');
      step('s0', { phase: 'end', kind: 'agent', api: 'agent.act', label: 'pay', status: 'passed', durationMs: 900, modelCalls: 1 });
      expect(shown()).not.toContain('Acting');
    });

    describe('test.step', () => {
      const feed = (reporter: ListReporter, testId = 't1') => (stepIndex: number, parent: number | undefined, progress: object) =>
        reporter.handle({
          type: 'step',
          testId,
          agent: 'default',
          repeat: 0,
          target: 'chromium',
          progress: {
            ...progress,
            identity: { attemptId: 'a1', attemptIndex: 0, stepId: `a1:${stepIndex}`, stepIndex, ...(parent === undefined ? {} : { parentStepId: `a1:${parent}` }) },
          },
        } as never);
      const group = (label: string) => ({ kind: 'step', api: 'test.step', label });
      const ended = { phase: 'end', status: 'passed', durationMs: 1_200, modelCalls: 0 };
      const act = { kind: 'agent', api: 'agent.act', label: 'pay' };

      it('lists a running test.step where it started, the steps inside it under it, then prints them nested', () => {
        const { chunks, lines, output } = liveCapture();
        const reporter = plainReporter(output, true);
        reporter.handle(runStarted());
        reporter.handle(plan([{ file: 'tests/case.e2e.ts', tests: 1 }]));
        reporter.handle(testStarted('t1', 'pays', 'chromium'));
        const step = feed(reporter);
        const shown = () => chunks.at(-1)!.replace(ANSI_PATTERN, '');
        step(0, undefined, { phase: 'start', ...group('Log in') });
        step(1, undefined, { phase: 'start', ...group('Check out') });
        step(2, 1, { phase: 'start', ...act });
        step(2, 1, { ...ended, ...act, modelCalls: 2 });
        step(3, 0, { phase: 'start', ...group('Type the password') });
        step(4, 3, { phase: 'start', kind: 'locator', api: 'locator.fill', label: 'Password' });
        step(4, 3, { ...ended, kind: 'locator', api: 'locator.fill', label: 'Password' });
        step(3, 0, { ...ended, ...group('Type the password') });
        const rows = () => shown().split('\n').filter((row) => /[◌✓×]/.test(row)).map((row) => row.replace(/^ {7}/, ''));
        expect(rows()).toEqual(['◌ Log in', '  ✓ Type the password 1.20s', '◌ Check out', '  ✓ agent.act "pay" 1.20s · 2 model calls']);
        step(1, undefined, { ...ended, ...group('Check out') });
        step(0, undefined, { ...ended, ...group('Log in'), status: 'failed' });
        expect(rows()).toEqual(['× Log in 1.20s failed', '  ✓ Type the password 1.20s', '✓ Check out 1.20s', '  ✓ agent.act "pay" 1.20s · 2 model calls']);

        reporter.handle(finished(result({ status: 'passed', id: 't1', title: ['pays'] })));
        const block = lines.slice(lines.findIndex((line) => line.includes('pays')) + 1).filter((line) => /[×✓]/.test(line));
        expect(block).toEqual([
          '     × Log in 1.20s failed',
          '     ✓ Check out 1.20s',
          '       ✓ agent.act "pay" 1.20s · 2 model calls',
        ]);
      });

      it('draws an open test.step once, and keeps the call running beside it as the current step', () => {
        const { chunks, output } = liveCapture();
        const reporter = plainReporter(output, true);
        reporter.handle(runStarted());
        reporter.handle(plan([{ file: 'tests/case.e2e.ts', tests: 1 }]));
        reporter.handle(testStarted('t1', 'pays', 'chromium'));
        const step = feed(reporter);
        const shown = () => chunks.at(-1)!.replace(ANSI_PATTERN, '');
        step(0, undefined, { phase: 'start', ...act });
        step(1, undefined, { phase: 'start', ...group('Log in') });
        expect(shown().match(/Log in/g)).toHaveLength(1);
        expect(shown()).toContain('agent.act "pay"');
        expect(shown()).not.toContain('test.step');
      });

      it('keeps a retry\'s steps under their test.step when a step of the attempt before ends late', () => {
        const { chunks, output } = liveCapture();
        const reporter = plainReporter(output, true);
        reporter.handle(runStarted());
        reporter.handle(plan([{ file: 'tests/case.e2e.ts', tests: 1 }]));
        reporter.handle(testStarted('t1', 'pays', 'chromium'));
        const at = (attemptIndex: number) => (stepIndex: number, parent: number | undefined, progress: object) =>
          reporter.handle({
            type: 'step', testId: 't1', agent: 'default', repeat: 0, target: 'chromium',
            progress: { ...progress, identity: { attemptId: `a${attemptIndex}`, attemptIndex, stepId: `a${attemptIndex}:${stepIndex}`, stepIndex, ...(parent === undefined ? {} : { parentStepId: `a${attemptIndex}:${parent}` }) } },
          } as never);
        const side = { kind: 'agent', api: 'agent.act', label: 'side' };
        at(0)(0, undefined, { phase: 'start', ...side });
        at(1)(0, undefined, { phase: 'start', ...group('Log in') });
        at(0)(0, undefined, { ...ended, ...side, status: 'cancelled' });
        at(1)(1, 0, { phase: 'start', ...act });
        at(1)(1, 0, { ...ended, ...act });
        at(1)(0, undefined, { ...ended, ...group('Log in') });
        const rows = chunks.at(-1)!.replace(ANSI_PATTERN, '').split('\n').filter((row) => /[✓×]/.test(row)).map((row) => row.replace(/^ {7}/, ''));
        expect(rows).toEqual(['× agent.act "side" 1.20s cancelled', '✓ Log in 1.20s', '  ✓ agent.act "pay" 1.20s']);
      });

      it('keeps a test.step of the attempt before under the one around it when it ends after a retry began', () => {
        const { chunks, output } = liveCapture();
        const reporter = plainReporter(output, true);
        reporter.handle(runStarted());
        reporter.handle(plan([{ file: 'tests/case.e2e.ts', tests: 1 }]));
        reporter.handle(testStarted('t1', 'pays', 'chromium'));
        const at = (attemptIndex: number) => (stepIndex: number, parent: number | undefined, progress: object) =>
          reporter.handle({
            type: 'step', testId: 't1', agent: 'default', repeat: 0, target: 'chromium',
            progress: { ...progress, identity: { attemptId: `a${attemptIndex}`, attemptIndex, stepId: `a${attemptIndex}:${stepIndex}`, stepIndex, ...(parent === undefined ? {} : { parentStepId: `a${attemptIndex}:${parent}` }) } },
          } as never);
        at(0)(0, undefined, { phase: 'start', ...group('Outer') });
        at(0)(1, 0, { phase: 'start', ...group('Inner') });
        at(1)(0, undefined, { phase: 'start', ...group('Outer') });
        at(0)(1, 0, { ...ended, ...group('Inner'), status: 'cancelled' });
        at(0)(0, undefined, { ...ended, ...group('Outer'), status: 'cancelled' });
        at(1)(0, undefined, { ...ended, ...group('Outer') });
        const rows = chunks.at(-1)!.replace(ANSI_PATTERN, '').split('\n').filter((row) => /[◌✓×]/.test(row)).map((row) => row.replace(/^ {7}/, ''));
        expect(rows).toEqual(['× Outer 1.20s cancelled', '  × Inner 1.20s cancelled', '✓ Outer 1.20s']);
      });

      it('lists a test.step whose end never came above the steps that ran in it', () => {
        const { lines, output } = liveCapture();
        const reporter = plainReporter(output, true);
        reporter.handle(runStarted());
        reporter.handle(plan([{ file: 'tests/case.e2e.ts', tests: 1 }]));
        reporter.handle(testStarted('t1', 'pays', 'chromium'));
        const step = feed(reporter);
        step(0, undefined, { phase: 'start', ...group('Log in') });
        step(1, 0, { phase: 'start', ...act });
        step(1, 0, { ...ended, ...act });
        reporter.handle(finished(result({ status: 'failed', id: 't1', title: ['pays'] })));
        const block = lines.slice(lines.findIndex((line) => line.includes('pays')) + 1).filter((line) => /[◌×✓]/.test(line));
        expect(block.slice(0, 2)).toEqual(['     ◌ Log in', '       ✓ agent.act "pay" 1.20s']);
      });

      it('never lets control characters of a test.step title through in the name of a step printed inside it', () => {
        const lines: string[] = [];
        const reporter = plainReporter({ write: (line) => lines.push(line) });
        reporter.handle(runStarted());
        reporter.handle(plan([{ file: 'tests/case.e2e.ts', tests: 1 }]));
        reporter.handle(testStarted('t1', 'pays', 'chromium'));
        const step = feed(reporter);
        step(0, undefined, { phase: 'start', ...group(`Check\u001b[2J out\nsecond ${'x'.repeat(300)}`) });
        step(1, 0, { phase: 'start', ...act });
        step(1, 0, { ...ended, ...act });
        const line = lines.find((printed) => printed.includes('agent.act'))!;
        expect(line.includes('\u001b') || line.includes('\n')).toBe(false);
        expect(line.length).toBeLessThan(200);
        expect(line).toContain('pays > Check');
      });

      it('prints an agent step as it ends, named after its test and the test.step calls around it, without a live window', () => {
        const lines: string[] = [];
        const reporter = plainReporter({ write: (line) => lines.push(line) });
        reporter.handle(runStarted());
        reporter.handle(plan([{ file: 'tests/case.e2e.ts', tests: 1 }]));
        reporter.handle(testStarted('t1', 'pays', 'chromium'));
        const step = feed(reporter);
        step(0, undefined, { phase: 'start', ...group('Check out') });
        step(1, 0, { phase: 'start', ...act });
        step(1, 0, { ...ended, ...act, modelCalls: 2 });
        step(2, 0, { phase: 'start', kind: 'locator', api: 'locator.tap', label: 'Pay' });
        step(2, 0, { ...ended, kind: 'locator', api: 'locator.tap', label: 'Pay' });
        step(0, undefined, { ...ended, ...group('Check out') });
        expect(lines.filter((line) => line.includes('✓'))).toEqual([
          '   ✓ pays > Check out > agent.act "pay" 1.20s · 2 model calls',
        ]);
      });

      it('keeps a green file of tests that only name plain calls on its one line', () => {
        const { lines, output } = liveCapture();
        const reporter = plainReporter(output, true);
        reporter.handle(runStarted());
        reporter.handle(plan([{ file: 'tests/a.e2e.ts', tests: 1 }, { file: 'tests/b.e2e.ts', tests: 1 }]));
        for (const [id, file] of [['t1', 'tests/a.e2e.ts'], ['t2', 'tests/b.e2e.ts']] as const) {
          reporter.handle(testStarted(id, 'pays', 'chromium', file));
          const step = feed(reporter, id);
          step(0, undefined, { phase: 'start', ...group('Log in') });
          step(1, 0, { phase: 'start', kind: 'locator', api: 'locator.tap', label: 'Pay' });
          step(1, 0, { ...ended, kind: 'locator', api: 'locator.tap', label: 'Pay' });
          step(0, undefined, { ...ended, ...group('Log in') });
          reporter.handle(finished(result({ status: 'passed', id, title: ['pays'], file })));
        }
        expect(lines.filter((line) => line.includes('Log in') || line.includes('pays'))).toEqual([]);
        expect(lines.filter((line) => line.includes('.e2e.ts'))).toHaveLength(2);
      });
    });

    it('keeps the newer of two concurrent steps shown when the older one ends first', () => {
      const { chunks, output } = liveCapture();
      const reporter = plainReporter(output, true);
      reporter.handle(runStarted());
      reporter.handle(plan([{ file: 'tests/case.e2e.ts', tests: 1 }]));
      reporter.handle(testStarted('t1', 'pays', 'chromium'));
      const step = (stepId: string, progress: object) =>
        reporter.handle({
          type: 'step',
          testId: 't1',
          agent: 'default',
          repeat: 0,
          target: 'chromium',
          progress: { ...progress, identity: { attemptId: 'a1', attemptIndex: 0, stepId, stepIndex: Number(stepId.slice(1)) } },
        } as never);
      const shown = () => chunks.at(-1)!.replace(ANSI_PATTERN, '');
      step('s0', { phase: 'start', kind: 'assertion', api: 'expect.toBeVisible', label: 'locator("p")' });
      step('s1', { phase: 'start', kind: 'agent', api: 'agent.act', label: 'pay' });
      step('s1', { phase: 'replay', api: 'agent.act', active: true });
      step('s0', { phase: 'end', kind: 'assertion', api: 'expect.toBeVisible', label: 'locator("p")', status: 'passed', durationMs: 5, modelCalls: 0 });
      expect(shown()).toContain('agent.act "pay"');
      expect(shown()).toContain('Replaying');
      expect(shown()).not.toContain('expect.toBeVisible');
      step('s1', { phase: 'activity', api: 'agent.act', activity: 'action' });
      step('s1', { phase: 'replay', api: 'agent.act', active: false });
      expect(shown()).toContain('agent.act "pay"');
      expect(shown()).toContain('Acting');
    });

    it('drops a step an earlier attempt left open once a retry starts its own', () => {
      const { chunks, output } = liveCapture();
      const reporter = plainReporter(output, true);
      reporter.handle(runStarted());
      reporter.handle(plan([{ file: 'tests/case.e2e.ts', tests: 1 }]));
      reporter.handle(testStarted('t1', 'pays', 'chromium'));
      const step = (attemptId: string, stepIndex: number, progress: object) =>
        reporter.handle({
          type: 'step',
          testId: 't1',
          agent: 'default',
          repeat: 0,
          target: 'chromium',
          progress: { ...progress, identity: { attemptId, attemptIndex: Number(attemptId.slice(1)), stepId: `${attemptId}:${stepIndex}`, stepIndex } },
        } as never);
      const shown = () => chunks.at(-1)!.replace(ANSI_PATTERN, '');
      step('a0', 0, { phase: 'start', kind: 'agent', api: 'agent.act', label: 'pay' });
      step('a1', 0, { phase: 'start', kind: 'locator', api: 'locator.tap', label: 'Pay' });
      step('a1', 0, { phase: 'end', kind: 'locator', api: 'locator.tap', label: 'Pay', status: 'passed', durationMs: 5, modelCalls: 0 });
      expect(shown()).toContain('└── pays');
      expect(shown()).not.toContain('agent.act');
    });

    it('keeps a retry shown when the timed-out attempt starts a step after it began', () => {
      const { chunks, output } = liveCapture();
      const reporter = plainReporter(output, true);
      reporter.handle(runStarted());
      reporter.handle(plan([{ file: 'tests/case.e2e.ts', tests: 1 }]));
      reporter.handle(testStarted('t1', 'pays', 'chromium'));
      const step = (attemptId: string, stepIndex: number, progress: object) =>
        reporter.handle({
          type: 'step',
          testId: 't1',
          agent: 'default',
          repeat: 0,
          target: 'chromium',
          progress: { ...progress, identity: { attemptId, attemptIndex: Number(attemptId.slice(1)), stepId: `${attemptId}:${stepIndex}`, stepIndex } },
        } as never);
      const shown = () => chunks.at(-1)!.replace(ANSI_PATTERN, '');
      step('a0', 0, { phase: 'start', kind: 'agent', api: 'agent.act', label: 'old pay' });
      step('a1', 0, { phase: 'start', kind: 'agent', api: 'agent.act', label: 'pay' });
      step('a1', 0, { phase: 'activity', api: 'agent.act', activity: 'observe' });
      step('a0', 1, { phase: 'start', kind: 'screen', api: 'screen.screenshot', label: 'after tap' });
      expect(shown()).not.toContain('screen.screenshot');
      step('a0', 1, { phase: 'end', kind: 'screen', api: 'screen.screenshot', label: 'after tap', status: 'passed', durationMs: 5, modelCalls: 0 });
      step('a1', 0, { phase: 'activity', api: 'agent.act', activity: 'action' });
      expect(shown()).toContain('agent.act "pay"');
      expect(shown()).toContain('Acting');
      expect(shown()).not.toContain('old pay');
    });

    it('shows the --step prompt under its paused test, after every step that ran, and takes it down', () => {
      const restore = withTerminalSize({ columns: 120, rows: 40 });
      try {
        const { chunks, lines, output } = liveCapture();
        const reporter = new ListReporter(output, { live: true, colors: false });
        reporter.handle(runStarted({ stepping: true }));
        reporter.handle(plan([{ file: 'tests/coffee.e2e.ts', tests: 1 }]));
        reporter.handle(testStarted('t1', 'orders a drink', 'chromium', 'tests/coffee.e2e.ts'));
        const step = (progress: object) => reporter.handle({ type: 'step', testId: 't1', agent: 'default', repeat: 0, target: 'chromium', progress } as never);
        step({ phase: 'start', kind: 'locator', api: 'app.open', label: '/' });
        step({ phase: 'end', kind: 'locator', api: 'app.open', label: '/', status: 'passed', durationMs: 85, modelCalls: 0 });
        const held: HeldStep = {
          kind: 'step',
          attachId: 'k3f9',
          target: 'chromium',
          testId: 't1',
          agent: 'default',
          repeat: 0,
          title: 'orders a drink',
          api: 'locator.click',
          label: 'getByRole("radio", name: "Latte")',
          source: { file: 'tests/coffee.e2e.ts', line: 7, column: 3 },
        };
        const shown = () => chunks.at(-1)!.replace(ANSI_PATTERN, '').split('\n').filter((line) => line.trim() !== '');
        showStepPrompt(reporter, { steps: [{ step: held, number: 2 }], help: false, holdSteps: true, viewer: true });
        expect(shown().slice(1, 4)).toEqual([
          '   └── orders a drink (k3f9)',
          '       ✓ app.open "/" 85ms',
          '       ⏸ step 2  locator.click "getByRole("radio", name: "Latte")"  tests/coffee.e2e.ts:7',
        ]);
        expect(shown().at(-3)).toContain('Duration');
        expect(shown().slice(-2)).toEqual([
          'Paused (k3f9) at step 2',
          '  press enter to run this step, press h to show help, press q to quit',
        ]);
        showStepPrompt(reporter, { steps: [{ step: held, number: 2 }], help: true, holdSteps: true, viewer: true });
        expect(shown().slice(-7)).toEqual([
          'Paused (k3f9) at step 2',
          '  press enter to run this step',
          '  press s to show the screen',
          '  press l to show the app log',
          '  press n to run this test without holding steps',
          '  press a to run all without holding steps',
          '  press q to quit',
        ]);
        const pay = { ...held, api: 'locator.click', label: 'getByRole("button", name: "Pay")', source: { file: 'tests/coffee.e2e.ts', line: 8, column: 3 } };
        showStepPrompt(reporter, { steps: [{ step: held, number: 2 }, { step: pay, number: 3 }], help: false, holdSteps: true });
        expect(shown().slice(3, 5)).toEqual([
          '       ⏸ step 2  locator.click "getByRole("radio", name: "Latte")"  tests/coffee.e2e.ts:7',
          '       ⏸ step 3  locator.click "getByRole("button", name: "Pay")"  tests/coffee.e2e.ts:8',
        ]);
        expect(shown().slice(-2)).toEqual([
          'Paused (k3f9) at steps 2, 3',
          '  press enter to run these 2 steps, press h to show help, press q to quit',
        ]);
        showStepPrompt(reporter, undefined);
        expect(chunks.at(-1)).not.toContain('step 2');
        expect(lines.join('\n')).not.toContain('step 2');
      } finally {
        restore();
      }
    });

    it('clips a long paused test title and keeps the attachment id visible', () => {
      const restore = withTerminalSize({ columns: 80, rows: 40 });

      try {
        const { chunks, output } = liveCapture();
        const reporter = new ListReporter(output, { live: true, colors: false });
        const title = 'orders a drink '.repeat(12);
        reporter.handle(runStarted({ stepping: true }));
        reporter.handle(plan([{ file: 'tests/case.e2e.ts', tests: 1 }]));
        reporter.handle(testStarted('t1', title, 'chromium'));
        const held: HeldStep = {
          kind: 'pause',
          attachId: 'k3f9',
          target: 'chromium',
          testId: 't1',
          agent: 'default',
          repeat: 0,
          title,
          api: 'screen.pause',
          label: 'pause',
        };
        showStepPrompt(reporter, {
          steps: [{ step: held, number: 0 }],
          help: false,
          holdSteps: true,
        });

        expect(chunks.at(-1)?.replace(ANSI_PATTERN, '')).toMatch(/└── orders a drink[^\n]*… \(k3f9\)\n/);
        showStepPrompt(reporter, undefined);
      } finally {
        restore();
      }
    });

    it('keeps the --step keys on a short terminal, cutting held steps first', () => {
      const restore = withTerminalSize({ columns: 120, rows: 18 });
      try {
        const { chunks, output } = liveCapture();
        const reporter = new ListReporter(output, { live: true, colors: false });
        reporter.handle(runStarted({ stepping: true }));
        reporter.handle(plan([{ file: 'tests/coffee.e2e.ts', tests: 1 }]));
        reporter.handle(testStarted('t1', 'orders a drink', 'chromium', 'tests/coffee.e2e.ts'));
        const held = (n: number): NumberedStep => ({
          step: {
            kind: 'step',
            attachId: 'k3f9',
            target: 'chromium',
            testId: 't1',
            agent: 'default',
            repeat: 0,
            title: 'orders a drink',
            api: 'locator.click',
            label: `button ${n}`,
          },
          number: n,
        });
        showStepPrompt(reporter, { steps: [held(2), held(3), held(4), held(5), held(6), held(7), held(8), held(9)], help: false, holdSteps: true });

        const window = chunks.at(-1)!.replace(ANSI_PATTERN, '');
        expect(window).toContain('press enter to run these 8 steps');
        expect(window).toContain('⏸ step 2');
        expect(window).not.toContain('⏸ step 9');
        expect(window.trimEnd().split('\n').at(-1)).toBe('  press enter to run these 8 steps, press h to show help, press q to quit');
        expect(window.split('\n').length).toBeLessThanOrEqual(18);
      } finally {
        restore();
      }
    });

    it('prints the --step prompt as one line without a live window', () => {
      const lines: string[] = [];
      const reporter = new ListReporter({ write: (line) => lines.push(line) }, { live: false, colors: false });
      const held: HeldStep = {
        kind: 'step',
        attachId: 'k3f9',
        target: 'chromium',
        testId: 't1',
        agent: 'default',
        repeat: 0,
        title: 'orders a drink',
        api: 'app.open',
        label: '/cart',
      };
      reporter.handle(testStarted('t1', 'orders a drink', 'chromium'));
      showStepPrompt(reporter, { steps: [{ step: held, number: 3 }], help: false, holdSteps: true, viewer: true });
      showStepPrompt(reporter, { steps: [{ step: held, number: 3 }], help: false, holdSteps: true, viewer: true });
      showStepPrompt(reporter, { steps: [{ step: held, number: 3 }], help: true, holdSteps: true, viewer: true });
      showStepPrompt(reporter, { steps: [{ step: held, number: 3 }, { step: { ...held, api: 'locator.click', label: 'Pay' }, number: 4 }], help: true, holdSteps: true });
      showStepPrompt(reporter, undefined);
      expect(lines).toEqual([
        'paused (k3f9) at step 3 of orders a drink [chromium]: app.open "/cart" · press enter to run this step, h to show help, q to quit',
        'paused (k3f9) at step 3 of orders a drink [chromium]: app.open "/cart" · press enter to run this step, ' +
          's to show the screen, l to show the app log, n to run this test without holding steps, a to run all without holding steps, q to quit',
        'paused (k3f9) at steps 3, 4 of orders a drink [chromium]: app.open "/cart"; locator.click "Pay" · press enter to run these 2 steps, ' +
          'n to run this test without holding steps, a to run all without holding steps, q to quit',
      ]);
    });

    it('shows a pause under its test in a run without --step, with enter to resume', () => {
      const restore = withTerminalSize({ columns: 120, rows: 40 });
      try {
        const { chunks, output } = liveCapture();
        const reporter = new ListReporter(output, { live: true, colors: false });
        reporter.handle(runStarted());
        reporter.handle(plan([{ file: 'tests/coffee.e2e.ts', tests: 1 }]));
        reporter.handle(testStarted('t1', 'orders a drink', 'chromium', 'tests/coffee.e2e.ts'));
        const held: HeldStep = {
          kind: 'pause',
          attachId: 'k3f9',
          target: 'chromium',
          testId: 't1',
          agent: 'default',
          repeat: 0,
          title: 'orders a drink',
          api: 'screen.pause',
          label: '',
          source: { file: 'tests/coffee.e2e.ts', line: 9, column: 3 },
        };

        showStepPrompt(reporter, { steps: [{ step: held, number: 0 }], help: false, holdSteps: false });
        const window = chunks.at(-1)!.replace(ANSI_PATTERN, '').split('\n').filter((line) => line.trim() !== '');
        const row = window.findIndex((line) => line.includes('orders a drink'));
        expect(window.slice(row, row + 2)).toEqual([
          '   └── orders a drink (k3f9)',
          '       ⏸ paused  screen.pause()  tests/coffee.e2e.ts:9',
        ]);
        expect(window.slice(-2)).toEqual([
          'Paused (k3f9) at screen.pause()',
          '  press enter to resume, press h to show help, press q to quit',
        ]);
        showStepPrompt(reporter, { steps: [{ step: held, number: 0 }], help: true, holdSteps: false, viewer: true });
        const help = chunks.at(-1)!.replace(ANSI_PATTERN, '').split('\n').filter((line) => line.trim() !== '');
        expect(help.slice(-5)).toEqual([
          'Paused (k3f9) at screen.pause()',
          '  press enter to resume',
          '  press s to show the screen',
          '  press l to show the app log',
          '  press q to quit',
        ]);
      } finally {
        restore();
      }
    });

    it('prints a pause as one line without a live window', () => {
      const lines: string[] = [];
      const reporter = new ListReporter({ write: (line) => lines.push(line) }, { live: false, colors: false });
      const held: HeldStep = {
        kind: 'pause',
        attachId: 'k3f9',
        target: 'chromium',
        testId: 't1',
        agent: 'default',
        repeat: 0,
        title: 'orders a drink',
        api: 'screen.pause',
        label: '',
        source: { file: 'tests/coffee.e2e.ts', line: 9, column: 3 },
      };

      showStepPrompt(reporter, { steps: [{ step: held, number: 0 }], help: false, holdSteps: false, keyboard: false });
      showStepPrompt(reporter, { steps: [{ step: held, number: 0 }], help: false, holdSteps: false });
      expect(lines).toEqual([
        'paused (k3f9) in orders a drink [chromium]: screen.pause() (tests/coffee.e2e.ts:9) · press enter to resume, h to show help, q to quit',
      ]);
    });

    it('clips a finished step label so the row keeps its tail at the terminal width', () => {
      const restore = withTerminalSize({ columns: 80, rows: 40 });
      try {
        const { chunks, output } = liveCapture();
        const reporter = plainReporter(output, true);
        reporter.handle(runStarted());
        reporter.handle(plan([{ file: 'tests/flow.e2e.ts', tests: 1 }]));
        reporter.handle(testStarted('t1', 'checkout', 'chromium', 'tests/flow.e2e.ts'));
        const label = 'add two todos named "Buy milk" and "Walk the dog", then mark the first one as done';
        const step = (progress: object) => reporter.handle({ type: 'step', testId: 't1', agent: 'default', repeat: 0, target: 'chromium', progress } as never);
        step({ phase: 'start', kind: 'agent', api: 'agent.act', label });
        step({ phase: 'end', kind: 'agent', api: 'agent.act', label, status: 'passed', durationMs: 4_200, modelCalls: 3 });
        const row = chunks.at(-1)!.replace(ANSI_PATTERN, '').split('\n').find((line) => line.includes('agent.act'))!;
        expect([...row].length).toBeLessThanOrEqual(78);
        expect(row).toMatch(/^ {7}✓ agent\.act "add two todos .*…" 4\.20s · 3 model calls$/);
      } finally {
        restore();
      }
    });

    it('clamps a wide-glyph AI row to the window by column and prints it whole in the final summary', () => {
      const restore = withTerminalSize({ columns: 60, rows: 40 });
      try {
        const { chunks, lines, output } = liveCapture();
        const reporter = plainReporter(output, true);
        reporter.handle(runStarted({ model: 'custom/日本語エージェント' }));
        reporter.handle(plan([{ file: 'tests/a.e2e.ts', tests: 2 }]));
        const step = (id: string, provider: string, model: string, calls: number) =>
          ({
            id,
            index: 0,
            kind: 'agent',
            api: 'agent.act',
            label: 'do it',
            status: 'passed',
            startedAt: new Date(0).toISOString(),
            durationMs: 10,
            events: [],
            artifacts: [],
            model: { provider, model, calls, inputTokens: 1_000, outputTokens: 100 },
          }) as unknown as AttemptRecord['steps'][number];
        reporter.handle(testStarted('t1', 'acts', 'chromium', 'tests/a.e2e.ts'));
        reporter.handle(finished(result({ status: 'passed', id: 't1', title: ['suite', 'acts'], file: 'tests/a.e2e.ts', attempts: [attempt({ steps: [step('s1', 'custom', '日本語エージェント', 2)] })] })));
        reporter.handle(testStarted('t2', 'judges', 'chromium', 'tests/a.e2e.ts'));
        reporter.handle(
          finished(result({ status: 'passed', id: 't2', title: ['suite', 'judges'], declarationIndex: 1, file: 'tests/a.e2e.ts', attempts: [attempt({ steps: [step('s2', 'typesafe-ai', 'jev', 1)] })] })),
        );
        const frame = chunks.at(-1)!;
        expect(() => encodeURIComponent(frame)).not.toThrow();
        const row = frame.replace(ANSI_PATTERN, '').split('\n').find((line) => line.trimStart().startsWith('AI '))!;
        expect(row).toMatch(/^ {9}AI {2}2\.2k tokens · 3 model calls · .*…$/u);
        expect(visibleWidth(row)).toBeLessThanOrEqual(59);
        expect(visibleWidth(row)).toBeGreaterThanOrEqual(57);
        expect(row).not.toContain('custom/日本語エージェント');
        reporter.handle(runFinished({ reportPath: 'r.json' }));
        const printed = lines.find((line) => line.trimStart().startsWith('AI '))!;
        expect(printed).toContain('2.2k tokens · 3 model calls · custom/日本語エージェント');
      } finally {
        restore();
      }
    });

    it('reserves a fixed running area so the summary stays put as calls come and go', () => {
      const restore = withTerminalSize({ rows: 40, columns: 100 });
      try {
        const { chunks, output } = liveCapture();
        const reporter = plainReporter(output, true);
        reporter.handle(runStarted());
        reporter.handle(plan([{ file: 'tests/flow.e2e.ts', tests: 1 }]));
        const summaryRow = (chunk: string) =>
          chunk.replace(ANSI_PATTERN, '').split('\n').findIndex((line) => line.startsWith(' Test Files'));
        const before = summaryRow(chunks.at(-1)!);
        reporter.handle(testStarted('t1', 'checkout', 'chromium', 'tests/flow.e2e.ts'));
        reporter.handle({ type: 'step', testId: 't1', agent: 'default', repeat: 0, target: 'chromium', progress: { phase: 'start', kind: 'agent', api: 'agent.act', label: 'pay' } });
        for (let i = 0; i < 4; i += 1) {
          reporter.handle({ type: 'step', testId: 't1', agent: 'default', repeat: 0, target: 'chromium', progress: { phase: 'event', api: 'agent.act', event: { kind: 'model', durationMs: 10, count: 100 } as never } });
        }
        const during = summaryRow(chunks.at(-1)!);
        reporter.handle({ type: 'step', testId: 't1', agent: 'default', repeat: 0, target: 'chromium', progress: { phase: 'end', kind: 'agent', api: 'agent.act', label: 'pay', status: 'passed', durationMs: 40, modelCalls: 4 } });
        const after = summaryRow(chunks.at(-1)!);
        expect(before).toBeGreaterThan(5);
        expect(during).toBe(before);
        expect(after).toBe(before);
      } finally {
        restore();
      }
    });

    it('prints a notice permanently above the live window', () => {
      const { chunks, lines, output } = liveCapture();
      const reporter = plainReporter(output, true);
      reporter.handle(runStarted());
      reporter.handle({
        type: 'notice',
        target: 'web',
        level: 'info',
        source: { kind: 'prepare', target: 'web' },
        message: 'Downloading missing Playwright browsers (first run): chromium...',
      });
      expect(lines).toContain(' prepare Downloading missing Playwright browsers (first run): chromium...');
      // oxlint-disable-next-line no-control-regex -- terminal escape sequences contain control characters
      const eraseIndex = chunks.findIndex((chunk) => /\u001b\[\d+A\u001b\[0J$/.test(chunk));
      const noticeIndex = chunks.findIndex((chunk) => chunk.includes('Downloading'));
      expect(eraseIndex).toBeGreaterThan(-1);
      expect(eraseIndex).toBeLessThan(noticeIndex);
      expect(chunks.at(-1)).toContain('Tests');
    });

    it('stays silent for output sinks without a raw channel', () => {
      const { lines, output } = capture();
      const reporter = new ListReporter(output, { live: true, colors: false });
      reporter.handle(testStarted('t1', 'signs in', 'chromium'));
      expect(lines).toEqual([]);
    });
    it('prints a test\u2019s console output above the window under one heading per source', () => {
      const { lines, output } = liveCapture();
      const reporter = plainReporter(output, true);
      reporter.handle(runStarted());
      reporter.handle(testStarted('t1', 'signs in', 'chromium'));
      const write = (stream: 'stdout' | 'stderr', text: string, pair?: { testId: string; agent: string; repeat: number }) =>
        reporter.handle({ type: 'output', target: 'chromium', pair, stream, text });
      const t1 = { testId: 't1', agent: 'default', repeat: 0 };
      write('stdout', 'hello\n', t1);
      write('stdout', 'two\nlines\n', t1);
      write('stderr', 'oops\n', t1);
      write('stdout', 'again\n', t1);
      write('stdout', 'no pair\n');
      expect(lines.slice(lines.indexOf('stdout | |chromium| tests/case.e2e.ts > signs in'))).toEqual([
        'stdout | |chromium| tests/case.e2e.ts > signs in',
        'hello',
        'two',
        'lines',
        'stderr | |chromium| tests/case.e2e.ts > signs in',
        'oops',
        'stdout | |chromium| tests/case.e2e.ts > signs in',
        'again',
        'stdout | |chromium|',
        'no pair',
      ]);
    });

    it('joins a line written in pieces and prints an unfinished one when the test\u2019s result arrives', () => {
      const { lines, output } = liveCapture();
      const reporter = plainReporter(output, true);
      reporter.handle(runStarted());
      reporter.handle(plan([{ file: 'tests/case.e2e.ts', tests: 1 }]));
      reporter.handle(testStarted('t1', 'signs in', 'chromium'));
      const write = (text: string) =>
        reporter.handle({ type: 'output', target: 'chromium', pair: { testId: 't1', agent: 'default', repeat: 0 }, stream: 'stdout', text });
      write('progress ');
      write('50%\nnext');
      expect(lines.filter((line) => line.startsWith('progress') || line.startsWith('next'))).toEqual(['progress 50%']);
      reporter.handle(finished(result({ status: 'passed', title: ['signs in'], id: 't1' })));
      const from = lines.indexOf('next');
      expect(from).toBeGreaterThan(-1);
      expect(lines.slice(from).some((line) => line.includes('signs in'))).toBe(true);
    });

    it('brings the output heading back after another line printed in between', () => {
      const { lines, output } = liveCapture();
      const reporter = plainReporter(output, true);
      reporter.handle(runStarted());
      reporter.handle(testStarted('t1', 'signs in', 'chromium'));
      reporter.handle({ type: 'output', target: 'chromium', pair: { testId: 't1', agent: 'default', repeat: 0 }, stream: 'stdout', text: 'one\n' });
      reporter.handle({ type: 'notice', target: 'chromium', level: 'info', source: { kind: 'worker', target: 'chromium' }, message: 'between' });
      reporter.handle({ type: 'output', target: 'chromium', pair: { testId: 't1', agent: 'default', repeat: 0 }, stream: 'stdout', text: 'two\n' });
      expect(lines.filter((line) => line.startsWith('stdout |'))).toHaveLength(2);
      expect(lines.at(-1)).toBe('two');
    });

    it('prints what the runner process printed above the window under a runner heading', () => {
      const { lines, output } = liveCapture();
      const reporter = plainReporter(output, true);
      reporter.handle(runStarted());
      reporter.handle({ type: 'output', pair: undefined, stream: 'stdout', text: 'from the ' });
      reporter.handle({ type: 'output', pair: undefined, stream: 'stdout', text: 'config\n' });
      reporter.handle({ type: 'output', pair: undefined, stream: 'stderr', text: 'a warning\n' });
      reporter.handle({ type: 'output', target: 'chromium', pair: undefined, stream: 'stdout', text: 'from a worker\n' });
      reporter.handle({ type: 'output', pair: undefined, stream: 'stdout', text: 'unfinished' });
      reporter.handle(runFinished({ reportPath: 'r.json' }));
      expect(lines.slice(lines.indexOf('stdout | runner'), lines.indexOf('stdout | runner') + 8)).toEqual([
        'stdout | runner',
        'from the config',
        'stderr | runner',
        'a warning',
        'stdout | |chromium|',
        'from a worker',
        'stdout | runner',
        'unfinished',
      ]);
    });

    it('pads the block to the bottom of a tall terminal and shrinks it as the log grows', () => {
      const restore = withTerminalSize({ rows: 60, columns: 120 });
      try {
        const { chunks, lines, output } = liveCapture();
        const reporter = plainReporter(output, true);
        reporter.handle(runStarted());
        reporter.handle(plan([{ file: 'tests/case.e2e.ts', tests: 2 }]));
        reporter.handle(testStarted('t1', 'signs in', 'chromium'));
        const painted = (chunk: string) => chunk.split('\n').length - 1;
        const above = lines.length;
        expect(painted(chunks.at(-1)!)).toBe(60 - 1 - above);
        expect(chunks.at(-1)!.replace(ANSI_PATTERN, '')).toMatch(/Duration {2}\d+m?s\n\n$/);
        reporter.handle({ type: 'notice', target: 'chromium', level: 'info', source: { kind: 'worker', target: 'chromium' }, message: 'one more line' });
        expect(painted(chunks.at(-1)!)).toBe(60 - 1 - above - 1);
      } finally {
        restore();
      }
    });

    it('stops shrinking at the rows the running area needs once the log has grown down to it', () => {
      const restore = withTerminalSize({ rows: 30, columns: 120 });
      try {
        const { chunks, output } = liveCapture();
        const reporter = plainReporter(output, true);
        reporter.handle(runStarted());
        reporter.handle(plan([{ file: 'tests/case.e2e.ts', tests: 2 }]));
        reporter.handle(testStarted('t1', 'signs in', 'chromium'));
        for (let i = 0; i < 40; i += 1) {
          reporter.handle({ type: 'notice', target: 'chromium', level: 'info', source: { kind: 'worker', target: 'chromium' }, message: `line ${i}` });
        }
        const rows = chunks.at(-1)!.split('\n').length - 1;
        expect(rows).toBeGreaterThanOrEqual(14 + 3 + 2);
        expect(rows).toBeLessThan(29);
        expect(chunks.at(-1)!).toContain('└── signs in');
      } finally {
        restore();
      }
    });

    it('counts a wrapped permanent line by its rows', () => {
      const restore = withTerminalSize({ rows: 40, columns: 40 });
      try {
        const { chunks, lines, output } = liveCapture();
        const reporter = plainReporter(output, true);
        reporter.handle(runStarted());
        reporter.handle(testStarted('t1', 'signs in', 'chromium'));
        const before = chunks.at(-1)!.split('\n').length - 1;
        reporter.handle({ type: 'notice', target: 'chromium', level: 'info', source: { kind: 'worker', target: 'chromium' }, message: 'x'.repeat(70) });
        expect(lines.at(-1)).toContain('x'.repeat(70));
        expect(chunks.at(-1)!.split('\n').length - 1).toBe(before - 2);
      } finally {
        restore();
      }
    });

    it('keeps the window within the terminal height and folds the tests that do not fit', () => {
      const restore = withTerminalSize({ rows: 8, columns: 60 });
      try {
        const { chunks, output } = liveCapture();
        const reporter = plainReporter(output, true);
        reporter.handle(runStarted());
        reporter.handle(plan([{ file: 'tests/a.e2e.ts', tests: 4 }]));
        for (const id of ['a', 'b', 'c', 'd']) {
          reporter.handle(testStarted(id, `test ${id}`, 'chromium', 'tests/a.e2e.ts'));
          reporter.handle({
            type: 'step',
            testId: id,
            agent: 'default',
            repeat: 0,
            target: 'chromium',
            progress: { phase: 'start', kind: 'agent', api: 'agent.act', label: `step ${id}` },
          });
          for (let i = 0; i < 5; i += 1) {
            reporter.handle({
              type: 'step',
              testId: id,
              agent: 'default',
              repeat: 0,
              target: 'chromium',
              progress: { phase: 'event', api: 'agent.act', event: { kind: 'model', durationMs: 10, count: 100 } as never },
            });
          }
        }
        const rowsPainted = chunks.map((chunk) => chunk.split('\n').length - 1);
        expect(Math.max(...rowsPainted)).toBeLessThanOrEqual(7);
        // oxlint-disable-next-line no-control-regex -- terminal escape sequences contain control characters
        const rowsErased = chunks.map((chunk) => Number(/\u001b\[(\d+)A/.exec(chunk)?.[1] ?? 0));
        expect(Math.max(...rowsErased)).toBeLessThanOrEqual(7);
        expect(chunks.at(-1)).toContain('more running');
      } finally {
        restore();
      }
    });

    it('keeps a paused test and its prompt in the window while many other tests run', () => {
      const restore = withTerminalSize({ rows: 24, columns: 120 });
      try {
        const { chunks, output } = liveCapture();
        const reporter = new ListReporter(output, { live: true, colors: false });
        reporter.handle(runStarted());
        reporter.handle(plan([{ file: 'tests/a.e2e.ts', tests: 8 }]));
        for (const id of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']) {
          reporter.handle(testStarted(id, `test ${id}`, 'chromium', 'tests/a.e2e.ts'));
        }
        const held: HeldStep = {
          kind: 'pause',
          attachId: 'k3f9',
          target: 'chromium',
          testId: 'h',
          agent: 'default',
          repeat: 0,
          title: 'test h',
          api: 'screen.pause',
          label: '',
          source: { file: 'tests/a.e2e.ts', line: 9, column: 3 },
        };

        showStepPrompt(reporter, { steps: [{ step: held, number: 0 }], help: false, holdSteps: false });
        const window = chunks.at(-1)!.replace(ANSI_PATTERN, '');
        expect(window).toContain('test h (k3f9)');
        expect(window).toContain('⏸ paused  screen.pause()  tests/a.e2e.ts:9');
        expect(window).toContain('press enter to resume');
      } finally {
        restore();
      }
    });
  });

  it('never writes control characters with live rendering off, whatever titles, error codes, phases, categories, or paths carry', () => {
    const raw: string[] = [];
    const reporter = new ListReporter({ write: (line) => raw.push(line), raw: (text) => raw.push(text) }, { live: false, colors: false });
    const esc = '\u001b[2J';
    reporter.handle(runStarted());
    reporter.handle(plan([{ file: `tests/${esc}a.e2e.ts`, tests: 1 }]));
    reporter.handle(testStarted('test-1', `bad\u0007title${esc}`, 'chromium', `tests/${esc}a.e2e.ts`));
    reporter.handle(finished(result({
      status: 'failed',
      file: `tests/${esc}a.e2e.ts`,
      title: [`bad\u0007title${esc}`],
      attempts: [attempt({
        status: 'failed',
        error: { category: 'test', code: `CODE${esc}`, message: `msg${esc}`, retryable: false },
      })],
    })));
    reporter.handle({
      type: 'run-error',
      error: { category: `infra${esc}` as never, code: `X${esc}`, message: 'm', retryable: false, phase: `prepare${esc}` as never },
    });
    reporter.handle(runFinished({ status: 'failed', exitCode: 1, reportPath: `/project/${esc}/report.json`, aiTracePath: `${esc}t.json` }));
    expect(raw.length).toBeGreaterThan(10);
    // oxlint-disable-next-line no-control-regex -- terminal escape sequences contain control characters
    expect(raw.some((line) => /[\u0000-\u001f\u007f]/.test(line))).toBe(false);
  });

  it('bounds a long title', () => {
    const { lines, output } = capture();
    const reporter = plainReporter(output);
    reporter.handle(plan([{ file: 'tests/a.e2e.ts', tests: 1 }]));
    reporter.handle(finished(result({ status: 'passed', file: 'tests/a.e2e.ts', title: ['x'.repeat(20_000)] })));
    const row = lines.find((line) => line.includes('xxxx'));
    expect(row).toBeDefined();
    expect(Buffer.byteLength(row!, 'utf8')).toBeLessThan(10_000);
  });
});

const GOLDEN_DIR = fileURLToPath(new URL('../fixtures/list-reporter/', import.meta.url));
const UPDATE_GOLDENS = process.env['E2E_GOLDEN_UPDATE'] === '1';
const FROZEN_NOW = new Date('2026-09-08T10:00:00.000Z');

function expectGolden(name: string, text: string): void {
  const file = path.join(GOLDEN_DIR, name);
  if (UPDATE_GOLDENS) {
    mkdirSync(GOLDEN_DIR, { recursive: true });
    writeFileSync(file, text);
  }
  expect(existsSync(file), `${file} is missing; run with E2E_GOLDEN_UPDATE=1`).toBe(true);
  expect(text).toBe(readFileSync(file, 'utf8'));
}

function stable(text: string, root?: string): string {
  const versioned = text.replace(/ e2e v\S+ /g, ' e2e v<version> ');
  return root === undefined ? versioned : versioned.split(root).join('/project');
}

function useGoldenTerminal(): void {
  let restoreSize: () => void = () => undefined;
  let savedTimeZone: string | undefined;
  beforeEach(() => {
    savedTimeZone = process.env['TZ'];
    process.env['TZ'] = 'UTC';
    restoreSize = withTerminalSize({ columns: 80, rows: 30 });
    vi.useFakeTimers({ now: FROZEN_NOW });
  });
  afterEach(() => {
    vi.useRealTimers();
    restoreSize();
    if (savedTimeZone === undefined) delete process.env['TZ'];
    else process.env['TZ'] = savedTimeZone;
  });
}

function agentStepRecord(
  label: string,
  usage: { provider: string; model: string; calls: number; inputTokens: number; outputTokens: number; estimatedCostUsd?: number },
  cache?: object,
): AttemptRecord['steps'][number] {
  return {
    id: label,
    index: 0,
    kind: 'agent',
    api: 'agent.act',
    label,
    status: 'passed',
    startedAt: new Date(0).toISOString(),
    durationMs: 10,
    events: [],
    artifacts: [],
    ...(cache === undefined ? {} : { cache }),
    model: usage,
  } as unknown as AttemptRecord['steps'][number];
}

describe('recording model mismatch', () => {
  it.each([false, true])('keeps distinct recordings with the same label, entry=%s', (hasEntry) => {
    const { lines, output } = capture();
    const reporter = plainReporter(output);
    reporter.handle(runStarted({ model: 'example/B' }));
    reporter.handle(plan([{ file: 'tests/case.e2e.ts', tests: 1 }]));
    const steps = [0, 1].map((index) => ({
      ...agentStepRecord('pay', { provider: 'unused', model: 'unused', calls: 0, inputTokens: 0, outputTokens: 0 }, {
        mode: 'self-finalized', replayedActions: 1, totalActions: 1, recordedBy: { provider: 'example', model: 'A' },
        ...(hasEntry ? { entry: `recording-${index}` } : {}),
      }),
      index,
    }));
    reporter.handle(finished(result({ status: 'flaky', attempts: [attempt({ status: 'failed', steps }), attempt({ index: 1, steps })] })));
    expect(lines.filter((line) => line.includes('recorded with'))).toHaveLength(2);
  });

  it('stays quiet for a per-call pinned agent', () => {
    const { lines, output } = capture();
    const reporter = plainReporter(output);
    reporter.handle(runStarted({ model: 'example/B' }));
    reporter.handle(plan([{ file: 'tests/case.e2e.ts', tests: 1 }]));
    const cached = agentStepRecord('pay', { provider: 'unused', model: 'unused', calls: 0, inputTokens: 0, outputTokens: 0 }, {
      mode: 'self-finalized', replayedActions: 1, totalActions: 1, recordedBy: { provider: 'example', model: 'A' },
    });
    cached.agent = 'buyer';
    reporter.handle(finished(result({ status: 'passed', agent: 'default', attempts: [attempt({ steps: [cached] })] })));
    expect(lines.filter((line) => line.includes('recorded with'))).toEqual([]);
  });

  it.each([false, true])('keeps serial retry notices in their file block among multiple files, live=%s', (live) => {
    const { lines, output } = capture();
    const reporter = plainReporter({ ...output, raw: () => {} }, live);
    reporter.handle(runStarted({ model: 'example/B' }));
    reporter.handle(plan([{ file: 'tests/case.e2e.ts', tests: 1 }, { file: 'tests/other.e2e.ts', tests: 1 }]));
    const cached = agentStepRecord('pay', { provider: 'unused', model: 'unused', calls: 0, inputTokens: 0, outputTokens: 0 }, {
      mode: 'self-finalized', replayedActions: 1, totalActions: 1, recordedBy: { provider: 'example', model: 'A' },
    });
    reporter.handle(serialGroup('serial', [{ members: [serialMember('test-1', { steps: [cached] })] }, { members: [serialMember('test-1', { steps: [cached] })] }]));
    reporter.handle(finished(result({ status: 'passed', serialGroupId: 'serial' })));
    reporter.handle(finished(result({ status: 'passed', id: 'other', file: 'tests/other.e2e.ts' })));
    const notices = lines.filter((line) => line.includes('recorded with'));
    expect(notices).toHaveLength(1);
    const at = lines.indexOf(notices[0]!);
    expect(at).toBeGreaterThan(lines.findIndex((line) => line.includes('tests/case.e2e.ts')));
    expect(at).toBeLessThan(lines.findIndex((line) => line.includes('tests/other.e2e.ts')));
  });

  it.each([false, true])('deduplicates retries inside the file block, live=%s', (live) => {
    const { lines, output } = capture();
    const reporter = plainReporter({ ...output, raw: () => {} }, live);
    reporter.handle(runStarted({ model: 'example/B' }));
    reporter.handle(plan([{ file: 'tests/case.e2e.ts', tests: 1 }]));
    const cached = agentStepRecord('pay', { provider: 'unused', model: 'unused', calls: 0, inputTokens: 0, outputTokens: 0 }, {
      mode: 'self-finalized', replayedActions: 1, totalActions: 1, recordedBy: { provider: 'example', model: 'A' },
    });
    reporter.handle(finished(result({ status: 'flaky', attempts: [attempt({ status: 'failed', steps: [cached] }), attempt({ index: 1, steps: [cached] })] })));
    const notices = lines.filter((line) => line.includes('recorded with'));
    expect(notices).toHaveLength(1);
    expect(lines.indexOf(notices[0]!)).toBeGreaterThan(lines.findIndex((line) => line.includes('tests/case.e2e.ts')));
    expect(notices[0]).toMatch(/^     /u);
  });

  it('prints only known mismatches and preserves the header', () => {
    for (const [configured, recorded, agent, expected] of [
      ['example/B', 'A', 'default', true], ['example/A', 'A', 'default', false],
      ['example/B', undefined, 'default', false], [undefined, 'A', 'default', false],
      ['example/B', 'A', 'pinned', false], ['example/B', 'A\n\u001b[31m', 'default', true],
    ] as const) {
      const { lines, output } = capture();
      const reporter = plainReporter(output);
      reporter.handle(runStarted(configured === undefined ? {} : { model: configured }));
      reporter.handle(plan([{ file: 'tests/case.e2e.ts', tests: 1 }]));
      const cached = agentStepRecord('pay', { provider: 'unused', model: 'unused', calls: 0, inputTokens: 0, outputTokens: 0 }, {
        mode: 'self-finalized', replayedActions: 1, totalActions: 1,
        ...(recorded === undefined ? {} : { recordedBy: { provider: 'example', model: recorded } }),
      });
      delete cached.model;
      reporter.handle(finished(result({ status: 'passed', agent, attempts: [attempt({ steps: [cached] })] })));
      const replays = lines.filter((line) => line.includes('recorded with'));
      const replayLine = expect.stringContaining('replayed · recorded with example/A');
      expect(replays).toEqual(expected ? [replayLine] : []);
      expect(lines.join('\n')).not.toContain('configured model');
    }
  });
});

describe('ListReporter goldens', () => {
  useGoldenTerminal();

  const step = (testId: string, progress: RunEventOf<'step'>['progress']): RunEventFact => ({ type: 'step', testId, agent: 'default', repeat: 0, target: 'chromium', progress });

  it('prints a passing run: header with agents, model, and CI, a ready service, file blocks, usage, cache, and the summary', () => {
    const { lines, output } = capture();
    const reporter = plainReporter(output);
    reporter.handle({ ...(runStarted({ targets: ['chromium', 'firefox'], ci: true, model: 'openai/gpt-5.6-luna-fast' }) as RunEventOf<'run-started'>), agents: ['buyer', 'admin'] });
    reporter.handle({ type: 'setup', step: { kind: 'service', name: 'compose', label: 'service "compose"' }, state: 'started' });
    vi.advanceTimersByTime(43_000);
    reporter.handle({ type: 'setup', step: { kind: 'service', name: 'compose', label: 'service "compose"' }, state: 'finished', durationMs: 43_000 });
    reporter.handle(plan([{ file: 'tests/checkout.e2e.ts', tests: 2 }, { file: 'tests/home.e2e.ts', tests: 1 }]));
    reporter.handle(testStarted('pays', 'checkout > pays', 'chromium', 'tests/checkout.e2e.ts'));
    reporter.handle(step('pays', { phase: 'start', kind: 'agent', api: 'agent.act', label: 'pay for the cart' }));
    reporter.handle(step('pays', { phase: 'end', kind: 'agent', api: 'agent.act', label: 'pay for the cart', status: 'passed', durationMs: 4_200, modelCalls: 3 }));
    vi.advanceTimersByTime(119_500);
    const paid = agentStepRecord(
      'pay for the cart',
      { provider: 'openai', model: 'gpt-5.6-luna-fast', calls: 3, inputTokens: 12_000, outputTokens: 400, estimatedCostUsd: 0.0123 },
      { mode: 'missed', reason: 'no-entry', replayedActions: 0, totalActions: 0 },
    );
    reporter.handle(finished(result({ status: 'passed', id: 'pays', file: 'tests/checkout.e2e.ts', title: ['checkout', 'pays'], attempts: [attempt({ durationMs: 4_300, steps: [paid] })] })));
    reporter.handle(finished(result({ status: 'passed', id: 'refunds', file: 'tests/checkout.e2e.ts', title: ['checkout', 'refunds'], declarationIndex: 1 })));
    reporter.handle(finished(result({ status: 'passed', id: 'home', file: 'tests/home.e2e.ts', title: ['renders'] })));
    reporter.handle(runFinished({ reportPath: '/project/.e2e/report.json', aiTracePath: '/project/.e2e/ai-trace.json' }));
    expectGolden('list-pass.txt', stable(lines.join('\n')));
  });

  it('prints a failing run: failed, timed-out, interrupted, skipped, and flaky results, then each failure with its code frame and evidence', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'e2e-list-golden-'));
    try {
      const source = path.join(root, 'tests', 'login.e2e.ts');
      mkdirSync(path.dirname(source));
      writeFileSync(source, ["import { test } from '@e2e-dev/web';", '', 'await app.open();', 'await expect(status).toContainText("Welcome");', 'await done();', '', 'export {};'].join('\n'));
      const { lines, output } = capture();
      const reporter = plainReporter(output);
      reporter.handle(runStarted({ projectRoot: root }));
      reporter.handle(plan([{ file: 'tests/login.e2e.ts', tests: 5 }, { file: 'tests/later.e2e.ts', tests: 1 }, { file: 'tests/retry.e2e.ts', tests: 1 }]));
      const failed = failedAttempt(
        'expect.toContainText failed\nexpected "Welcome", got "Sign in"',
        `TestError: expect.toContainText failed\n    at async Object.fn (${source}:4:22)`,
      );
      failed.error!.source = { file: 'tests/login.e2e.ts', line: 4, column: 22 };
      failed.failure = { url: 'https://app.test/login', candidates: ['heading "Sign in"'], screen: 'attempt-1:artifact:2' };
      failed.artifacts = [
        { id: 'attempt-1:artifact:0', kind: 'video', mediaType: 'video/webm', path: 'chromium/login/attempt-0/video/video.webm', startedAt: new Date(0).toISOString(), redaction: 'incomplete', producer: { kind: 'attempt' } },
        { id: 'attempt-1:artifact:1', kind: 'download', mediaType: 'text/csv', path: 'chromium/login/attempt-0/downloads/export.csv', redaction: 'complete', producer: { kind: 'attempt' } },
        { id: 'attempt-1:artifact:2', kind: 'log', mediaType: 'text/plain', path: 'chromium/login/attempt-0/screen.txt', redaction: 'complete', producer: { kind: 'attempt' } },
      ];
      reporter.handle(finished(result({ status: 'passed', id: 'opens', file: 'tests/login.e2e.ts', title: ['login', 'opens'] })));
      reporter.handle(finished(result({ status: 'failed', id: 'welcomes', file: 'tests/login.e2e.ts', title: ['login', 'welcomes'], declarationIndex: 1, attempts: [failed] })));
      reporter.handle(finished(result({ status: 'timed-out', id: 'slow', file: 'tests/login.e2e.ts', title: ['login', 'slow'], declarationIndex: 2, attempts: [attempt({ status: 'timed-out', durationMs: 30_000 })] })));
      reporter.handle(finished(result({ status: 'interrupted', id: 'cut', file: 'tests/login.e2e.ts', title: ['login', 'cut'], declarationIndex: 3, attempts: [attempt({ status: 'interrupted' })] })));
      reporter.handle(finished(result({ status: 'skipped', id: 'sso', file: 'tests/login.e2e.ts', title: ['login', 'signs in with SSO'], declarationIndex: 4, skipReason: 'no SSO in test' })));
      reporter.handle(finished(result({ status: 'skipped', id: 'later', file: 'tests/later.e2e.ts', title: ['later'], skipReason: 'wip feature', attempts: [] })));
      const judged = agentStepRecord('check the cart', { provider: 'typesafe-ai', model: 'jev', calls: 2, inputTokens: 900, outputTokens: 100 });
      reporter.handle(
        finished(result({ status: 'flaky', id: 'retry', file: 'tests/retry.e2e.ts', title: ['retries'], attempts: [failedAttempt('first try'), attempt({ id: 'attempt-2', index: 1, durationMs: 50, steps: [judged] })] })),
      );
      reporter.handle(runFinished({ status: 'failed', exitCode: 1, reportPath: path.join(root, '.e2e', 'report.json') }));
      reporter.rows([{ label: 'JUnit', text: '.e2e/junit.xml' }]);
      expectGolden('list-fail.txt', stable(lines.join('\n'), root));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('prints the code frame from the error\'s source when its stack names no project line, as for a cause a timer made', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'e2e-list-source-frame-'));
    try {
      const source = path.join(root, 'tests', 'title.e2e.ts');
      mkdirSync(path.dirname(source));
      writeFileSync(source, ["import { test } from '@e2e-dev/web';", '', 'await screen.navigate("/");', 'await expect(screen).toHaveTitle("Nope");', '', 'export {};'].join('\n'));
      const { lines, output } = capture();
      const reporter = plainReporter(output);
      reporter.handle(runStarted({ projectRoot: root }));
      reporter.handle(plan([{ file: 'tests/title.e2e.ts', tests: 1 }]));
      const failed = failedAttempt(
        'expect.toHaveTitle failed\nexpected: title "Nope"',
        'EngineError: the operation exceeded its 1ms budget\n    at listOnTimeout (node:internal/timers:685:17)\n    at process.processTimers (node:internal/timers:618:7)',
      );
      failed.error!.source = { file: 'tests/title.e2e.ts', line: 4, column: 22 };
      reporter.handle(finished(result({ status: 'failed', id: 'title', file: 'tests/title.e2e.ts', title: ['title'], attempts: [failed] })));
      reporter.handle(runFinished({ status: 'failed', exitCode: 1 }));
      const text = stable(lines.join('\n'), root);
      expect(text).toContain('❯ tests/title.e2e.ts:4:22');
      expect(text).toContain('await expect(screen).toHaveTitle("Nope");');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('prints a config failure: the run error, empty counters, and no report', () => {
    const { lines, output } = capture();
    const reporter = plainReporter(output);
    reporter.handle({ type: 'run-error', error: { category: 'configuration', code: 'INVALID_CONFIG', message: 'unknown config key "nope"', retryable: false, phase: 'config' } });
    reporter.handle(runFinished({ status: 'error', exitCode: 2 }));
    expectGolden('list-error.txt', stable(lines.join('\n')));
  });

  it('prints an interrupted run: the setup step it cut, each interrupt, the failure limit, and the interrupt wording on empty counters', () => {
    const { lines, output } = capture();
    const reporter = plainReporter(output);
    reporter.handle({ ...(runStarted({ model: 'gateway/openai/gpt-5.6-luna' }) as RunEventOf<'run-started'>), agents: ['ux'] });
    reporter.handle({ type: 'setup', step: { kind: 'service', name: 'postgres', label: 'service "postgres"' }, state: 'started' });
    reporter.handle({ type: 'run-interrupted', mode: 'graceful' });
    reporter.handle({ type: 'run-interrupted', mode: 'forced' });
    reporter.handle({ type: 'run-stopped', failures: 3, limit: 3 });
    reporter.handle(runFinished({ status: 'interrupted', exitCode: 130, reportPath: '/project/.e2e/report.json' }));
    expectGolden('list-interrupted.txt', stable(lines.join('\n')));
  });

  it('paints the live window through a run: setup, counters, finished and current steps, each activity, reasoning, cache replay, and the blocks', () => {
    const transcript: string[] = [];
    const frames: string[] = [];
    const output = {
      write: (line: string) => transcript.push(line.replace(ANSI_PATTERN, '')),
      raw: (text: string) => frames.push(text.replace(ANSI_PATTERN, '')),
    };
    const snap = (moment: string) => {
      const frame = frames.at(-1)!.replace(/\n+$/, '').replace(/\n{3,}/g, (run) => `\n⋮ ${run.length - 1} blank rows\n`);
      transcript.push(`┄┄┄ frame: ${moment} ┄┄┄`, ...frame.split('\n'), '┄┄┄');
    };
    const reporter = plainReporter(output, true);
    const at = FROZEN_NOW.toISOString();
    reporter.handle(runStarted());
    const prepare = { kind: 'prepare', target: 'chromium', engine: 'playwright' } as const;
    reporter.handle({ type: 'setup', step: prepare, state: 'started' });
    reporter.handle({ type: 'notice', target: 'chromium', level: 'info', source: { kind: 'prepare', target: 'chromium' }, message: 'Downloading missing Playwright browsers (first run): chromium...' });
    reporter.handle({ type: 'setup', step: prepare, state: 'finished', durationMs: 13_200 });
    snap('before the plan, no clock');
    reporter.handle({ type: 'setup', step: { kind: 'service', name: 'compose', label: 'service "compose"' }, state: 'started' });
    vi.advanceTimersByTime(900);
    snap('a setup step in flight');
    reporter.handle({ type: 'setup', step: { kind: 'service', name: 'compose', label: 'service "compose"' }, state: 'finished', durationMs: 900 });
    reporter.handle(plan([{ file: 'tests/checkout.e2e.ts', tests: 2 }, { file: 'tests/home.e2e.ts', tests: 1 }, { file: 'tests/admin.e2e.ts', tests: 1 }]));
    snap('the plan');
    reporter.handle(testStarted('pays', 'pays', 'chromium', 'tests/checkout.e2e.ts'));
    reporter.handle(testStarted('refunds', 'refunds', 'chromium', 'tests/checkout.e2e.ts'));
    reporter.handle(step('pays', { phase: 'start', kind: 'agent', api: 'agent.act', label: 'add to cart' }));
    reporter.handle(step('pays', { phase: 'end', kind: 'agent', api: 'agent.act', label: 'add to cart', status: 'passed', durationMs: 4_200, modelCalls: 3 }));
    reporter.handle(step('pays', { phase: 'start', kind: 'agent', api: 'agent.act', label: 'pay' }));
    reporter.handle(step('pays', { phase: 'activity', api: 'agent.act', activity: 'action' }));
    vi.advanceTimersByTime(1_000);
    snap('a finished step, then the current one acting');
    reporter.handle(step('pays', { phase: 'event', api: 'agent.act', event: { kind: 'engine', name: 'tool:tap', detail: 'tap button "Pay"', startedAt: at, durationMs: 27, status: 'passed' } }));
    reporter.handle(step('pays', { phase: 'activity', api: 'agent.act', activity: 'observe' }));
    snap('observing after an action');
    reporter.handle(step('pays', { phase: 'event', api: 'agent.act', event: { kind: 'observation', startedAt: at, durationMs: 16_000, status: 'passed' } as never }));
    reporter.handle(step('pays', { phase: 'event', api: 'agent.act', event: { kind: 'model', startedAt: at, durationMs: 1_200, status: 'passed', count: 1_100 } as never }));
    snap('the screen read done, a model turn by token count, and the model thinking again');
    reporter.handle(
      step('pays', { phase: 'event', api: 'agent.act', event: { kind: 'model', startedAt: at, durationMs: 9_000, status: 'passed', inputTokens: 6, outputTokens: 127, reasoning: 'The modal blocks checkout.\nClosing it first.' } }),
    );
    snap('a model turn with its reasoning, then thinking again');
    reporter.handle(step('pays', { phase: 'replay', api: 'agent.act', active: true }));
    reporter.handle(step('pays', { phase: 'event', api: 'agent.act', event: { kind: 'engine', name: 'tap', detail: 'tap button "Confirm"', startedAt: at, durationMs: 31, status: 'passed' } }));
    snap('the trace cache replaying');
    reporter.handle(step('pays', { phase: 'replay', api: 'agent.act', active: false }));
    snap('the cache handing off to the model');
    reporter.handle(step('pays', { phase: 'end', kind: 'agent', api: 'agent.act', label: 'pay', status: 'passed', durationMs: 30_000, modelCalls: 2 }));
    reporter.handle(step('refunds', { phase: 'start', kind: 'locator', api: 'locator.tap', label: 'Refund' }));
    snap('a deterministic step, with no wait row');
    reporter.handle(finished(result({ status: 'passed', id: 'pays', file: 'tests/checkout.e2e.ts', title: ['pays'] })));
    reporter.handle(finished(result({ status: 'passed', id: 'refunds', file: 'tests/checkout.e2e.ts', title: ['refunds'], declarationIndex: 1 })));
    reporter.handle(finished(result({ status: 'passed', id: 'home', file: 'tests/home.e2e.ts', title: ['renders'] })));
    reporter.handle(finished(result({ status: 'failed', id: 'admin', file: 'tests/admin.e2e.ts', title: ['bans'], attempts: [failedAttempt('ban button missing')] })));
    snap('counters after the results');
    reporter.handle(runFinished({ status: 'failed', exitCode: 1, reportPath: '/project/.e2e/report.json' }));
    expectGolden('list-live-frames.txt', stable(transcript.join('\n')));
  });
});

describe('explore runs', () => {
  const GOAL = 'Explore checkout like a first-time buyer';
  const FINDING = {
    id: 'f-1',
    index: 0,
    step: 1,
    kind: 'issue' as const,
    severity: 4 as const,
    title: 'Cart total shows $0.00 with two items',
    expected: 'The total equals the sum of the two line items',
    actual: 'The cart shows "Total: $0.00" under two items priced $12.00 and $8.00 each',
    reproduction: ['Open the catalog', 'Add two books to the cart', 'Open the cart'],
    path: '/cart',
    artifactId: 'shot-1',
    reportedAt: '2026-09-11T10:00:05.000Z',
  };
  const WARNING = {
    ...FINDING,
    id: 'f-2',
    index: 1,
    step: 2,
    kind: 'warning' as const,
    severity: 1 as const,
    title: 'Footer misspells Receive',
    expected: 'Receive',
    actual: 'Recieve',
    reproduction: ['Scroll to the footer'],
    path: '/',
    artifactId: undefined,
    reportedAt: '2026-09-11T10:00:20.000Z',
  };
  const STEP_1 = { index: 1, title: 'Cart', instruction: 'Add two books and open the cart' };
  const STEP_2 = { index: 2, title: 'Checkout', instruction: 'Pay for the cart' };

  function explore(progress: Extract<RunEventFact, { type: 'explore' }>['progress']): RunEventFact {
    return { type: 'explore', progress };
  }

  function stepEvent(progress: RunEventOf<'step'>['progress']): RunEventFact {
    return { type: 'step', testId: 't1', agent: 'default', repeat: 0, target: 'web', progress };
  }

  function engineEvent(name: string, detail?: string): RunEventFact {
    return stepEvent({
      phase: 'event',
      api: 'agent.act',
      event: { kind: 'engine', name, startedAt: '2026-09-11T10:00:04.000Z', durationMs: 40, status: 'passed', ...(detail === undefined ? {} : { detail }) },
    });
  }

  function play(reporter: ListReporter): void {
    reporter.handle(runStarted({ targets: ['web'] }));
    reporter.handle(plan([{ file: 'explore', target: 'web', tests: 1 }]));
    reporter.handle(testStarted('t1', GOAL, 'web', 'explore'));
    reporter.handle(explore({ phase: 'started', goal: GOAL, budgets: { maxSteps: 4, timeoutMs: 300_000 } }));
    reporter.handle(explore({ phase: 'planning', closing: false }));
    reporter.handle(stepEvent({ phase: 'start', kind: 'agent', api: 'agent.extract', label: 'Plan the next step' }));
    reporter.handle(stepEvent({ phase: 'end', kind: 'agent', api: 'agent.extract', label: 'Plan the next step', status: 'passed', durationMs: 900, modelCalls: 1 }));
    reporter.handle(explore({ phase: 'step-started', step: STEP_1 }));
    reporter.handle(stepEvent({ phase: 'start', kind: 'agent', api: 'agent.act', label: STEP_1.instruction }));
    reporter.handle(engineEvent('tap', 'tap link "Catalog"'));
    reporter.handle(engineEvent('tap', 'tap button "Add to cart"'));
    reporter.handle(engineEvent('tool:report_finding'));
    reporter.handle(explore({ phase: 'finding', finding: FINDING }));
    reporter.handle(stepEvent({ phase: 'end', kind: 'agent', api: 'agent.act', label: STEP_1.instruction, status: 'passed', durationMs: 32_000, modelCalls: 6 }));
    reporter.handle(explore({ phase: 'step-finished', step: { ...STEP_1, status: 'passed', summary: 'Cart holds two items', startedAt: '2026-09-11T10:00:01.000Z', durationMs: 32_000 } }));
    reporter.handle(explore({ phase: 'planning', closing: false }));
    reporter.handle(explore({ phase: 'step-started', step: STEP_2 }));
    reporter.handle(explore({ phase: 'finding', finding: WARNING }));
    reporter.handle(
      explore({
        phase: 'step-finished',
        step: { ...STEP_2, status: 'failed', summary: 'The Pay button stayed disabled with every field filled', errorCode: 'STEP_FAILED', startedAt: '2026-09-11T10:00:40.000Z', durationMs: 91_000 },
      }),
    );
    reporter.handle(explore({ phase: 'finished', ended: 'finished', summary: 'Checkout cannot be completed. Script the cart total.' }));
    reporter.handle(
      finished(
        result({
          status: 'failed',
          id: 't1',
          file: 'explore',
          title: [GOAL],
          target: 'web',
          attempts: [
            attempt({
              status: 'failed',
              error: { category: 'test', code: 'ASSERTION_FAILED', message: 'exploration found 1 issue(s): [severity 4] Cart total shows $0.00 with two items', retryable: false },
              artifacts: [{ id: 'shot-1', kind: 'screenshot', mediaType: 'image/png', path: 'web/explore-checkout-like-a-first-time-buyer-1ec1fbacae1eaff1/default/attempt-0/finding-1.png', redaction: 'complete', producer: { kind: 'attempt' } }],
            }),
          ],
        }),
      ),
    );
    reporter.handle(runFinished({ status: 'failed', exitCode: 1, reportPath: '/project/.e2e/report.json' }));
  }

  describe('golden', () => {
    useGoldenTerminal();

    it('without a live window, streams the header, each finding, and each step as they happen, then the findings with their evidence', () => {
      const { lines, output } = capture();
      play(plainReporter(output));
      expectGolden('list-explore.txt', stable(lines.join('\n')));
    });
  });

  it('badges the exploration with the target its test started on, not the first configured one', () => {
    const { lines, output } = capture();
    const reporter = plainReporter(output);
    reporter.handle(runStarted({ targets: ['capacity', 'mixed'] }));
    reporter.handle(plan([{ file: 'explore', target: 'mixed', tests: 1 }]));
    reporter.handle(testStarted('t1', GOAL, 'mixed', 'explore'));
    reporter.handle(explore({ phase: 'started', goal: GOAL, budgets: { maxSteps: 4, timeoutMs: 300_000 } }));
    const header = lines.find((line) => line.includes('Exploring'));
    expect(header).toContain('|mixed|');
    expect(header).not.toContain('|capacity|');
  });

  describe('a finding that arrives after its step ended', () => {
    const LATE = { ...FINDING, reportedAt: '2026-09-11T10:00:34.000Z' };
    const LATE_LINE = '⚑ high issue  Cart total shows $0.00 with two items (/cart) · step 1';

    function untilStepOneEnded(reporter: ListReporter): void {
      reporter.handle(runStarted({ targets: ['web'] }));
      reporter.handle(plan([{ file: 'explore', target: 'web', tests: 1 }]));
      reporter.handle(testStarted('t1', GOAL, 'web', 'explore'));
      reporter.handle(explore({ phase: 'started', goal: GOAL, budgets: { maxSteps: 4, timeoutMs: 300_000 } }));
      reporter.handle(explore({ phase: 'step-started', step: STEP_1 }));
      reporter.handle(explore({ phase: 'step-finished', step: { ...STEP_1, status: 'exhausted', startedAt: '2026-09-11T10:00:01.000Z', durationMs: 32_000 } }));
    }

    it('prints it in the log under the row already printed, naming its step', () => {
      const { lines, output } = capture();
      const reporter = plainReporter(output);
      untilStepOneEnded(reporter);
      reporter.handle(explore({ phase: 'planning', closing: false }));
      reporter.handle(explore({ phase: 'finding', finding: LATE }));
      expect(lines.slice(-2)).toEqual(['   × 1  Cart 32.00s ended at its limit', `   ${LATE_LINE}`]);
    });

    it('shows it in the live window at once, naming its step, while the planner works and through the next step', () => {
      const frames: string[] = [];
      const reporter = plainReporter({ write: () => {}, raw: (text) => frames.push(text.replace(ANSI_PATTERN, '')) }, true);
      untilStepOneEnded(reporter);
      reporter.handle(explore({ phase: 'planning', closing: false }));
      reporter.handle(explore({ phase: 'finding', finding: LATE }));
      expect(frames.at(-1)).toContain(LATE_LINE);
      expect(frames.at(-1)).toContain('× 1  Cart 32.00s · 1 finding ended at its limit');
      reporter.handle(explore({ phase: 'step-started', step: STEP_2 }));
      expect(frames.at(-1)).toContain(LATE_LINE);
      expect(frames.at(-1)).toContain('Steps  1 done of 4 · step 2 running');
      reporter.handle(explore({ phase: 'step-finished', step: { ...STEP_2, status: 'passed', startedAt: '2026-09-11T10:00:40.000Z', durationMs: 9_000 } }));
      expect(frames.at(-1)).not.toContain(LATE_LINE);
    });
  });

  it('badges the record with the explored target after its test has finished', () => {
    const lines: string[] = [];
    const output = { write: (line: string) => lines.push(line.replace(ANSI_PATTERN, '')), raw: () => {} };
    const reporter = plainReporter(output, true);
    reporter.handle(runStarted({ targets: ['capacity', 'mixed'] }));
    reporter.handle(plan([{ file: 'explore', target: 'mixed', tests: 1 }]));
    reporter.handle(testStarted('t1', GOAL, 'mixed', 'explore'));
    reporter.handle(explore({ phase: 'started', goal: GOAL, budgets: { maxSteps: 4, timeoutMs: 300_000 } }));
    reporter.handle(explore({ phase: 'finished', ended: 'finished', summary: 'Nothing to report.' }));
    reporter.handle(finished(result({ status: 'passed', id: 't1', file: 'explore', title: [GOAL], target: 'mixed', attempts: [attempt({ status: 'passed' })] })));
    reporter.handle(runFinished({ status: 'passed', exitCode: 0, reportPath: '/project/.e2e/report.json' }));
    const header = lines.find((line) => line.includes('Explored'));
    expect(header).toContain('|mixed|');
    expect(header).not.toContain('|capacity|');
  });

  it('with a live window, shows the exploration in the window and prints the record with its steps once the run is over', () => {
    const lines: string[] = [];
    const frames: string[] = [];
    const output = {
      write: (line: string) => lines.push(line.replace(ANSI_PATTERN, '')),
      raw: (text: string) => frames.push(text.replace(ANSI_PATTERN, '')),
    };
    const reporter = plainReporter(output, true);
    reporter.handle(runStarted({ targets: ['web'] }));
    reporter.handle(plan([{ file: 'explore', target: 'web', tests: 1 }]));
    reporter.handle(testStarted('t1', GOAL, 'web', 'explore'));
    reporter.handle(explore({ phase: 'started', goal: GOAL, budgets: { maxSteps: 4, timeoutMs: 300_000 } }));
    reporter.handle(explore({ phase: 'planning', closing: false }));
    expect(frames.at(-1)).toContain('↳ planning step 1 of 4');
    expect(frames.at(-1)).toContain('Steps  0 done of 4 · planning');
    reporter.handle(explore({ phase: 'planning', closing: true }));
    expect(frames.at(-1)).toContain('↳ planning the closing assessment');
    expect(frames.at(-1)).toContain('Steps  0 done of 4 · closing');
    reporter.handle(explore({ phase: 'step-started', step: STEP_1 }));
    reporter.handle(stepEvent({ phase: 'start', kind: 'agent', api: 'agent.act', label: STEP_1.instruction }));
    reporter.handle(
      stepEvent({
        phase: 'event',
        api: 'agent.act',
        event: {
          kind: 'model',
          startedAt: '2026-09-11T10:00:03.000Z',
          durationMs: 2_500,
          status: 'passed',
          reasoning: 'The cart total is stale; adding an item first.',
        },
      }),
    );
    reporter.handle(engineEvent('tap', 'tap button "Add to cart"'));
    reporter.handle(engineEvent('tool:report_finding'));
    reporter.handle(explore({ phase: 'finding', finding: FINDING }));
    const frame = frames.at(-1)!;
    expect(frame).toContain(`Exploring  ${GOAL}`);
    expect(frame).toContain('↳ 1  Cart (step 1 of 4)');
    expect(frame).toContain('• Thinking (2.50s) · The cart total is stale; adding an item first.');
    expect(frame).toContain('› tap button "Add to cart" (40ms)');
    expect(frame).toContain('⚑ high issue  Cart total shows $0.00 with two items (/cart)');
    expect(frame).not.toContain('report_finding');
    expect(frame).toContain('Findings  1 issue');
    expect(frame).toContain('Steps  0 done of 4 · step 1 running');
    expect(lines).toEqual(expect.not.arrayContaining([expect.stringContaining('Exploring')]));
    play(reporter);
    expect(lines).toContain(` × |web| Explored  ${GOAL}`);
    expect(lines).toContain('   ✓ 1  Cart 32.00s · 2 actions · 1 finding');
    expect(lines).toContain('   × 2  Checkout 91.00s · 1 finding failed');
    expect(lines.join('\n')).not.toContain('Failed Tests');
  });

  it('leaves one blank line between setup rows and the exploration', () => {
    const { lines, output } = capture();
    const reporter = plainReporter(output);
    reporter.handle(runStarted({ targets: ['web'] }));
    serviceReady(reporter);
    reporter.handle(plan([{ file: 'explore', target: 'web', tests: 1 }]));
    reporter.handle(testStarted('t1', GOAL, 'web', 'explore'));
    reporter.handle(explore({ phase: 'started', goal: GOAL, budgets: { maxSteps: 4, timeoutMs: 300_000 } }));
    expect(lines.slice(-3)).toEqual([' service app  ready 900ms', '', ` ❯ |web| Exploring  ${GOAL}`]);
  });

  it('keeps a failure that is not the findings verdict, such as a run that explored nothing', () => {
    const { lines, output } = capture();
    const reporter = plainReporter(output);
    reporter.handle(runStarted({ targets: ['web'] }));
    reporter.handle(plan([{ file: 'explore', target: 'web', tests: 1 }]));
    reporter.handle(testStarted('t1', GOAL, 'web', 'explore'));
    reporter.handle(explore({ phase: 'started', goal: GOAL, budgets: { maxSteps: 4, timeoutMs: 300_000 } }));
    reporter.handle(explore({ phase: 'finished', ended: 'aborted' }));
    reporter.handle(
      finished(
        result({
          status: 'failed',
          id: 't1',
          file: 'explore',
          title: [GOAL],
          target: 'web',
          attempts: [
            attempt({
              status: 'failed',
              error: { category: 'test', code: 'AUTOMATION_UNSUPPORTED', message: 'exploration concluded nothing: no step ran and no finding was recorded', retryable: false },
            }),
          ],
        }),
      ),
    );
    reporter.handle(runFinished({ status: 'failed', exitCode: 1 }));
    expect(lines).toContain('   no step ran');
    expect(lines).toContain('   ended: the run was cut short');
    expect(lines.join('\n')).toContain('AUTOMATION_UNSUPPORTED: exploration concluded nothing');
    expect(lines).toContain('   Findings  none');
    expect(lines).toContain('      Steps  0 of 4 · the run was cut short');
  });
});

describe('screenshots row', () => {
  const step = (api: string, artifacts: string[]) =>
    ({ id: api, index: 0, kind: 'app', api, label: '', status: 'passed', startedAt: new Date(0).toISOString(), durationMs: 1, events: [], artifacts }) as unknown as AttemptRecord['steps'][number];
  const shot = (id: string, file: string): AttemptRecord['artifacts'][number] =>
    ({ id, kind: 'screenshot', mediaType: 'image/png', path: file, redaction: 'complete', producer: { kind: 'step', stepId: 'screen.screenshot' } });

  it('names each screen.screenshot and locator.screenshot file, ordinary and serial, and leaves out assertion and failure screenshots', () => {
    const { lines, output } = capture();
    const reporter = plainReporter(output);
    reporter.handle(runStarted());
    reporter.handle(plan([{ file: 'tests/case.e2e.ts', tests: 2 }]));
    const group = serialGroup('g1', [{ members: [serialMember('m1', { steps: [step('screen.screenshot', ['g:0'])] })] }]) as RunEventOf<'serial-group'>;
    group.group.attempts[0]!.artifacts.push(shot('g:0', 'wizard/attempt-1/screenshots/001-wizard.png'));
    reporter.handle(group);
    reporter.handle(finished(result({ status: 'passed', id: 'm1', title: ['wizard', 'step 1'], serialGroupId: 'g1' })));
    const taken = attempt({
      steps: [step('screen.screenshot', ['a:0']), step('agent.assert', ['a:1']), step('locator.screenshot', ['a:3'])],
      artifacts: [shot('a:0', 'case/attempt-1/screenshots/001-plan.png'), shot('a:1', 'case/attempt-1/screenshots/002-assert.png'), shot('a:2', 'case/attempt-1/failure.png'), shot('a:3', 'case/attempt-1/screenshots/003-total.png')],
    });
    reporter.handle(finished(result({ status: 'passed', declarationIndex: 1, attempts: [taken] })));
    reporter.handle(runFinished());
    expect(lines.filter((line) => line.includes('.png'))).toEqual([
      'Screenshots  .e2e/artifacts/wizard/attempt-1/screenshots/001-wizard.png',
      '             .e2e/artifacts/case/attempt-1/screenshots/001-plan.png',
      '             .e2e/artifacts/case/attempt-1/screenshots/003-total.png',
    ]);
  });

  it('counts the files past the first ten', () => {
    const { lines, output } = capture();
    const reporter = plainReporter(output);
    reporter.handle(runStarted());
    reporter.handle(plan([{ file: 'tests/case.e2e.ts', tests: 1 }]));
    const ids = Array.from({ length: 12 }, (_, index) => `a:${index}`);
    reporter.handle(finished(result({
      status: 'passed',
      attempts: [attempt({ steps: [step('screen.screenshot', ids)], artifacts: ids.map((id, index) => shot(id, `s/${index}.png`)) })],
    })));
    reporter.handle(runFinished());
    const row = lines.findIndex((line) => line.startsWith('Screenshots'));
    expect(lines.slice(row, row + 11)).toEqual([
      'Screenshots  .e2e/artifacts/s/0.png',
      ...Array.from({ length: 9 }, (_, index) => `             .e2e/artifacts/s/${index + 1}.png`),
      '             and 2 more (the report lists every artifact)',
    ]);
  });
});

describe('line progress', () => {
  const failed = () => finished(result({ status: 'failed', id: 'b', title: ['beta'], declarationIndex: 1, attempts: [failedAttempt('wrong value')] }));

  it('without a terminal, prints a counted row per result and brings the output heading back after it', () => {
    const { lines, output } = capture();
    const reporter = new ListReporter(output, { live: false, colors: false, progress: new LineProgress() });
    reporter.handle(runStarted());
    reporter.handle(plan([{ file: 'tests/case.e2e.ts', tests: 2 }]));
    reporter.handle(testStarted('a', 'alpha', 'chromium'));
    reporter.handle(testStarted('b', 'beta', 'chromium'));
    const log = (text: string) => reporter.handle({ type: 'output', target: 'chromium', pair: { testId: 'a', agent: 'default', repeat: 0 }, stream: 'stdout', text });
    const start = lines.length;
    log('first\n');
    reporter.handle(finished(result({ status: 'passed', id: 'b', title: ['beta'], declarationIndex: 1 })));
    log('second\n');
    reporter.handle(finished(result({ status: 'timed-out', id: 'a', title: ['alpha'], attempts: [failedAttempt('too slow')] })));
    const heading = 'stdout | |chromium| tests/case.e2e.ts > alpha';
    expect(lines.slice(start, start + 6)).toEqual([
      heading,
      'first',
      '[1/2] |chromium| tests/case.e2e.ts > beta (passed)',
      heading,
      'second',
      '[2/2] |chromium| tests/case.e2e.ts > alpha (timed out)',
    ]);
  });

  it('leaves the failure for Failed Tests when the progress waits for the end, as dot does', () => {
    const { lines, output } = capture();
    const reporter = new ListReporter(output, { live: false, colors: false, progress: new DotProgress('stdout', () => undefined, false) });
    reporter.handle(runStarted());
    reporter.handle(plan([{ file: 'tests/case.e2e.ts', tests: 1 }]));
    reporter.handle(failed());
    expect(lines).not.toContain('ASSERTION_FAILED: wrong value');
    reporter.handle(runFinished({ status: 'failed', exitCode: 1 }));
    expect(lines.filter((line) => line === 'ASSERTION_FAILED: wrong value')).toHaveLength(1);
    expect(lines.some((line) => line.includes('Failed Tests 1'))).toBe(true);
  });

  it.each([
    {
      first: 'test output',
      event: { type: 'output', target: 'chromium', pair: { testId: 'a', agent: 'default', repeat: 0 }, stream: 'stdout', text: 'hello\n' },
      printed: 'hello\n.\n',
    },
    {
      first: 'a pause',
      event: {
        type: 'paused', attachId: 'k3f9', testId: 'a', agent: 'default', repeat: 0, target: 'chromium', titlePath: ['alpha'], reason: 'pause',
        steps: [{ number: 0, api: 'screen.pause', label: '' }],
        keys: [{ key: 'enter', does: 'resume' }],
      },
      printed: 'paused (k3f9) in alpha [chromium]: screen.pause() · press enter to resume\n.\n',
    },
    { first: 'a mark', event: undefined, printed: '.\n' },
  ] satisfies { first: string; event: RunEventFact | undefined; printed: string }[])('with dot, leaves one blank line between setup rows and $first', ({ event, printed }) => {
    let text = '';
    const progress = new DotProgress('stdout', (_stream, chunk) => { text += chunk; }, false);
    const reporter = new ListReporter({ write: (line) => { text += `${line}\n`; } }, { live: false, colors: false, progress });
    reporter.handle(runStarted());
    serviceReady(reporter);
    reporter.handle(plan([{ file: 'tests/case.e2e.ts', tests: 1 }]));
    reporter.handle(testStarted('a', 'alpha', 'chromium'));
    if (event !== undefined) reporter.handle(event);
    reporter.handle(finished(result({ status: 'passed', id: 'a', title: ['alpha'] })));
    reporter.handle(runFinished());
    expect(text).toContain(` service app  ready 900ms\n\n${printed}\n Test Files`);
  });

  it('on a terminal, keeps one blank line between setup rows and the painted row until a failure prints its own', () => {
    const frames: string[] = [];
    const lines: string[] = [];
    const reporter = new ListReporter(
      { write: (line) => lines.push(line), raw: (text) => frames.push(text.replace(ANSI_PATTERN, '')) },
      { live: true, colors: false, progress: new LineProgress() },
    );
    reporter.handle(runStarted());
    serviceReady(reporter);
    reporter.handle(plan([{ file: 'tests/case.e2e.ts', tests: 2 }]));
    reporter.handle(testStarted('b', 'beta', 'chromium'));
    expect(frames.at(-1)).toBe('\n[0/2] |chromium| tests/case.e2e.ts > beta (running)\n');

    workerNotice(reporter);
    expect(lines.slice(-2)).toEqual([' service app  ready 900ms', ' info    worker 1: watch live at https://live.example']);
    expect(frames.at(-1)).toBe('\n[0/2] |chromium| tests/case.e2e.ts > beta (running)\n');

    reporter.handle(failed());
    expect(lines.slice(-5)).toEqual([
      ' info    worker 1: watch live at https://live.example',
      '',
      ' FAIL  |chromium| tests/case.e2e.ts > beta',
      'ASSERTION_FAILED: wrong value',
      '',
    ]);
    expect(frames.at(-1)).toBe('[1/2] |chromium| tests/case.e2e.ts > beta (failed)\n');
    reporter.handle(runFinished({ status: 'failed', exitCode: 1 }));
  });

  it('on a terminal after a silent setup, spaces the painted row from a worker notice printed before the first test, not from one printed after it', () => {
    const run = (events: (reporter: ListReporter) => void) => {
      const frames: string[] = [];
      const reporter = new ListReporter(
        { write: () => undefined, raw: (text) => frames.push(text.replace(ANSI_PATTERN, '')) },
        { live: true, colors: false, progress: new LineProgress() },
      );
      reporter.handle(runStarted());
      reporter.handle(plan([{ file: 'tests/case.e2e.ts', tests: 1 }]));
      events(reporter);
      const frame = frames.at(-1);
      reporter.handle(runFinished());
      return frame;
    };
    const started = testStarted('a', 'alpha', 'chromium');
    const row = '[0/1] |chromium| tests/case.e2e.ts > alpha (running)\n';

    const noticeFirst = run((reporter) => {
      workerNotice(reporter);
      reporter.handle(started);
    });
    expect(noticeFirst).toBe(`\n${row}`);

    const testFirst = run((reporter) => {
      reporter.handle(started);
      workerNotice(reporter);
    });
    expect(testFirst).toBe(row);
  });

  it('on a terminal, keeps one row painted under the log: the test that started or finished last', () => {
    const restore = withTerminalSize({ columns: 60, rows: 40 });
    try {
      const chunks: string[] = [];
      const lines: string[] = [];
      const output = { write: (line: string) => lines.push(line), raw: (text: string) => chunks.push(text) };
      const reporter = new ListReporter(output, { live: true, colors: false, progress: new LineProgress() });
      const painted = () => chunks.at(-1)!.replace(ANSI_PATTERN, '').split('\n').filter((row) => row !== '');
      reporter.handle(runStarted());
      expect(painted()).toEqual([]);
      reporter.handle(plan([{ file: 'tests/case.e2e.ts', tests: 3 }]));
      reporter.handle(testStarted('a', 'alpha', 'chromium'));
      expect(painted()).toEqual(['[0/3] |chromium| tests/case.e2e.ts > alpha (running)']);
      reporter.handle(testStarted('b', 'beta', 'chromium'));
      expect(painted()).toEqual(['[0/3] |chromium| tests/case.e2e.ts > beta (running)']);
      const logged = lines.length;
      reporter.handle(finished(result({ status: 'passed', id: 'a', title: ['alpha'] })));
      expect(painted()).toEqual(['[1/3] |chromium| tests/case.e2e.ts > alpha (passed)']);
      expect(lines.slice(logged)).toEqual([]);

      reporter.handle({ type: 'output', stream: 'stdout', text: 'runner says hi\n' });
      expect(lines.slice(logged)).toEqual(['stdout | runner', 'runner says hi']);
      expect(chunks.at(-2)).toBe('\u001b[1A\u001b[0J');
      expect(painted()).toEqual(['[1/3] |chromium| tests/case.e2e.ts > alpha (passed)']);

      reporter.handle(failed());
      expect(lines.slice(-3)).toEqual([' FAIL  |chromium| tests/case.e2e.ts > beta', 'ASSERTION_FAILED: wrong value', '']);
      expect(painted()).toEqual(['[2/3] |chromium| tests/case.e2e.ts > beta (failed)']);

      reporter.handle(testStarted('c', `gamma\n${'wide 漢字 '.repeat(12)}`, 'chromium'));
      expect(painted()).toEqual(['[2/3] |chromium| tests/case.e2e.ts > gamma wide… (running)']);
      reporter.handle(finished(result({ status: 'timed-out', id: 'c', title: [`gamma ${'wide '.repeat(12)}`], declarationIndex: 2, attempts: [failedAttempt('too slow')] })));
      expect(painted()).toEqual(['[3/3] |chromium| tests/case.e2e.ts > gamma wi… (timed out)']);
      expect(visibleWidth(painted()[0]!)).toBe(58);

      const before = chunks.length;
      reporter.handle(runFinished({ status: 'failed', exitCode: 1 }));
      expect(chunks.slice(before)).toEqual(['\u001b[1A\u001b[0J']);
      expect(lines.some((line) => /^\[\d\/3\]/u.test(line))).toBe(false);
    } finally {
      restore();
    }
  });
});

describe('colors of a view that paints', () => {
  const supported = picocolors.isColorSupported;
  beforeEach(() => {
    picocolors.isColorSupported = false;
  });
  afterEach(() => {
    picocolors.isColorSupported = supported;
    vi.unstubAllEnvs();
  });

  it.each([
    { env: '', colored: true },
    { env: '1', colored: false },
  ])('NO_COLOR=$env on a terminal picocolors sees none on: colored $colored, for list and line', ({ env, colored }) => {
    vi.stubEnv('NO_COLOR', env);
    for (const progress of [undefined, new LineProgress()]) {
      const lines: string[] = [];
      const reporter = new ListReporter({ write: (line) => lines.push(line), raw: () => undefined }, { live: true, ...(progress === undefined ? {} : { progress }) });
      reporter.handle(runStarted());
      reporter.handle(runFinished());
      expect(lines.some((line) => line.includes('\u001b['))).toBe(colored);
    }
  });
});
