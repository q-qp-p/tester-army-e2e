import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { E2EConfig } from '../../src/index.ts';
import type { RunEvent } from '../../src/run/events.ts';
import { createFakeEngine, FAKE_APP_URL } from '../helpers/fake-engine.ts';
import { assertValidReport } from '../helpers/report-schema.ts';
import { runProject, runProjectWithConfigFile, workerFakeConfigSource } from '../helpers/run-project.ts';

const SUITE = `import { test, expect } from 'e2e';

test.beforeEach(async ({ screen }) => {
  await screen.navigate('/');
});

test('saves, then expects two buttons', async ({ screen }) => {
  await screen.getByRole('button', { name: 'Submit' }).tap();
  await expect(screen.getByRole('button')).toHaveCount(2, { timeout: 300 });
});
`;

const PASSING_ORDER = `import { test } from 'e2e';

test('submits an order the app rejects as expected', async ({ app, screen }) => {
  await app.open();
  await screen.getByRole('button', { name: 'Submit' }).tap();
});
`;

describe('traces', () => {
  it(
    "keeps each step's events, files what the app logged under the step it happened in, and writes the page the last event names",
    async () => {
      const fake = createFakeEngine({
        platform: 'web',
        onOpen: (options) => {
          options.onEvent?.({ type: 'console', level: 'warning', text: 'booting' });
        },
        perform: (_ref, _action, _call, index) => {
          fake.emit(index, { type: 'network', method: 'POST', url: `${FAKE_APP_URL}/api/save`, status: 500 });
        },
      });
      const events: RunEvent[] = [];
      const { outcome, project } = await runProject(
        { 'tests/save.e2e.ts': SUITE },
        {
          appUrl: FAKE_APP_URL,
          config: { targets: [{ name: 'fake', engine: fake.engine }], actionTimeout: 300 } as E2EConfig,
          runOptions: { onEvent: (event) => void events.push(event) },
        },
      );
      try {
        assertValidReport(outcome.report);
        const attempt = outcome.report.run.results[0]!.attempts[0]!;
        const [open, tap, count] = attempt.steps;
        expect(open).toMatchObject({ api: 'screen.navigate', phase: 'beforeEach' });
        expect(open!.events).toEqual([]);
        expect(tap!.phase).toBeUndefined();
        expect(tap!.events).toEqual([
          expect.objectContaining({
            kind: 'network',
            status: 'failed',
            count: 1,
            network: { method: 'POST', url: `${FAKE_APP_URL}/api/save`, status: 500 },
          }),
          expect.objectContaining({ kind: 'engine', name: 'tap', status: 'passed', detail: 'tap button "Submit"' }),
        ]);
        expect(attempt.appLog).toEqual([
          { source: 'console', level: 'warning', text: 'booting', at: expect.any(String) },
          { source: 'network', level: 'error', text: `POST ${FAKE_APP_URL}/api/save 500`, at: expect.any(String), step: tap!.index },
        ]);
        expect(count!.events).toEqual([expect.objectContaining({ kind: 'poll', name: 'expect', status: 'failed', detail: expect.stringMatching(/^count 1 \(1 match\) x\d+$/) })]);
        expect(count!.events[0]!.count).toBeGreaterThan(1);

        const finished = events.find((event) => event.type === 'run-finished');
        const pages = finished?.type === 'run-finished' ? Object.values(finished.traces ?? {}) : [];
        expect(pages).toEqual([expect.stringMatching(/^\.e2e\/results\/save-saves-then-expects-two-buttons-[0-9a-f]{16}\/trace\.md$/)]);
        const page = readFileSync(path.join(project.dir, pages[0]!), 'utf8');
        expect(page).toContain('1. ✓ `screen.navigate` `/` (');
        expect(page).toContain('in beforeEach)');
        expect(page).toContain('   - ✗ `POST /api/save` 500 (0ms)');
        expect(page).toContain('- step 2 · ✗ network error: `POST /api/save 500`');
        expect(page).toContain('- before step 1 · ⚠ console warning: `booting`');
        expect(page).toContain('   - tap button "Submit" (');
        expect(page).toMatch(/ {3}- expect gave up after \d+ reads in [\d.]+m?s: count 1 \(1 match\) x\d+/);
      } finally {
        project.cleanup();
      }
    },
    30_000,
  );

  it(
    'renders per-step network logs with 2xx metadata, folded polls, failure bodies, and secret redaction',
    async () => {
      const fake = createFakeEngine({
        platform: 'web',
        perform: (_ref, _action, _call, index) => {
          fake.emit(index, {
            type: 'network',
            method: 'GET',
            url: `${FAKE_APP_URL}/api/cart/super-secret-value?token=unregistered-query`,
            status: 200,
            durationMs: 14,
            resourceType: 'fetch',
            contentType: 'application/json',
            responseBody: '{"items":[],"secret":"super-secret-value"}',
          });
          for (let i = 0; i < 3; i += 1) {
            fake.emit(index, {
              type: 'network',
              method: 'GET',
              url: `${FAKE_APP_URL}/api/poll`,
              status: 200,
              durationMs: 9,
              resourceType: 'fetch',
            });
          }
          fake.emit(index, {
            type: 'network',
            method: 'POST',
            url: `${FAKE_APP_URL}/api/orders`,
            status: 422,
            statusText: 'Unprocessable Entity',
            durationMs: 63,
            resourceType: 'fetch',
            contentType: 'application/json',
            responseBody: '{"error":"coupon expired","secret":"super-secret-value"}',
          });
        },
      });
      const { outcome, project } = await runProject(
        { 'tests/save.e2e.ts': SUITE },
        {
          appUrl: FAKE_APP_URL,
          config: {
            targets: [{ name: 'fake', engine: fake.engine }],
            actionTimeout: 300,
            secrets: { apiKey: 'super-secret-value' },
          } as E2EConfig,
        },
      );
      try {
        assertValidReport(outcome.report);
        const page = readTrace(project.dir, outcome.report.run.results[0]!.id)!;
        expect(page).not.toContain('super-secret-value');
        expect(page).not.toContain('unregistered-query');
        expect(page).not.toContain('"items":[]');
        expect(page).toContain('   - ⇄ `GET /api/cart/<secret:apiKey>` 200 (14ms)');
        expect(page).toContain('   - ⇄ `GET /api/poll` 200 ×3 (9ms)');
        expect(page).toContain('   - ⚠ `POST /api/orders` 422 (63ms)');
        expect(page).toContain('     - body: `{"error":"coupon expired","secret":"<secret:apiKey>"}`');
        expect(page).not.toContain('   - ⚠ network warning:');
        const attempt = outcome.report.run.results[0]!.attempts[0]!;
        expect(attempt.appLog?.some((line) => line.source === 'network' && line.text === `POST ${FAKE_APP_URL}/api/orders 422 Unprocessable Entity`)).toBe(true);
        const orders = attempt.steps.flatMap((step) => step.events).find((event) => event.network?.url === `${FAKE_APP_URL}/api/orders`);
        expect(orders?.network?.responseBody).toBe('{"error":"coupon expired","secret":"<secret:apiKey>"}');
      } finally {
        project.cleanup();
      }
    },
    30_000,
  );

  it(
    "keeps a 4xx body in a passing attempt's report under trace: 'on'",
    async () => {
      const fake = createFakeEngine({
        platform: 'web',
        perform: (_ref, _action, _call, index) => {
          fake.emit(index, {
            type: 'network',
            method: 'POST',
            url: `${FAKE_APP_URL}/api/orders`,
            status: 422,
            resourceType: 'fetch',
            contentType: 'application/json',
            durationMs: 20,
            responseBody: '{"error":"coupon expired"}',
          });
        },
      });
      const { outcome, project } = await runProject(
        { 'tests/orders.e2e.ts': PASSING_ORDER },
        { appUrl: FAKE_APP_URL, config: { targets: [{ name: 'fake', engine: fake.engine }], trace: 'on' } as E2EConfig },
      );
      try {
        assertValidReport(outcome.report);
        const result = outcome.report.run.results[0]!;
        expect(result.status).toBe('passed');
        const orders = result.attempts[0]!.steps.flatMap((step) => step.events).find((event) => event.kind === 'network');
        expect(orders?.network).toEqual({ method: 'POST', url: `${FAKE_APP_URL}/api/orders`, status: 422, resourceType: 'fetch', contentType: 'application/json', responseBody: '{"error":"coupon expired"}' });
        expect(readTrace(project.dir, result.id)).toContain('     - body: `{"error":"coupon expired"}`');
      } finally {
        project.cleanup();
      }
    },
    30_000,
  );

  it(
    'keeps the screen each step left and what the engine said the attempt ran on, in the report and on the page',
    async () => {
      let taps = 0;
      const screenAfter = (index: number, names: readonly string[]) =>
        fake.emit(index, {
          type: 'snapshot',
          snapshot: {
            root: { ref: { id: 'root', revision: '' }, role: 'document', children: names.map((name, child) => ({ ref: { id: `t${taps}-${child}`, revision: '' }, role: 'button', name })) },
            viewport: { width: 390, height: 844 },
            location: `${FAKE_APP_URL}/`,
          },
        });
      const fake = createFakeEngine({
        platform: 'web',
        perform: (_ref, _action, _call, index) => {
          taps += 1;
          screenAfter(index, taps === 1 ? ['Submit'] : ['Submit', 'Undo']);
        },
        info: { device: 'Pixel 9', os: 'Android 16' },
      });
      const { engine } = fake;
      const suite = SUITE.replace("await screen.getByRole('button', { name: 'Submit' }).tap();", "await screen.getByRole('button', { name: 'Submit' }).tap();\n  await screen.getByRole('button', { name: 'Submit' }).tap();");
      const { outcome, project } = await runProject(
        { 'tests/save.e2e.ts': suite },
        { appUrl: FAKE_APP_URL, config: { targets: [{ name: 'fake', engine }], actionTimeout: 300 } as E2EConfig },
      );
      try {
        assertValidReport(outcome.report);
        const attempt = outcome.report.run.results[0]!.attempts[0]!;
        expect(attempt.environment).toEqual({ device: 'Pixel 9', os: 'Android 16' });
        const [, first, second] = attempt.steps;
        expect(first!.screen).toMatchObject({ nodes: 2, changes: [] });
        expect(second!.screen).toMatchObject({ since: 1, changes: ['added button "Undo"'] });
        const page = readTrace(project.dir, outcome.report.run.results[0]!.id)!;
        expect(page).toContain('Ran on: device `Pixel 9` · os `Android 16`');
        expect(page).toContain('   - screen: 1 change since step 2 at `/`, 3 nodes\n     - `added button "Undo"`');
      } finally {
        project.cleanup();
      }
      let asked: boolean | undefined;
      const untraced = createFakeEngine({
        onOpen: (options) => {
          asked = options.traced === true;
        },
        perform: () => {
          untraced.emit(0, { type: 'network', method: 'POST', url: 'https://app.test/api/save', status: 500 });
        },
      });
      const off = await runProject(
        { 'tests/save.e2e.ts': suite },
        { appUrl: FAKE_APP_URL, config: { targets: [{ name: 'fake', engine: untraced.engine }], actionTimeout: 300, trace: 'off' } as E2EConfig },
      );
      off.project.cleanup();
      expect(asked).toBe(false);
      const offAttempt = off.outcome.report.run.results[0]!.attempts[0]!;
      const offSteps = offAttempt.steps;
      expect(offSteps.length).toBeGreaterThan(0);
      expect(offSteps.filter((step) => step.screen !== undefined)).toEqual([]);
      expect(offSteps.flatMap((step) => step.events).filter((event) => event.kind === 'network')).toEqual([]);
      expect(offAttempt.appLog?.some((line) => line.source === 'network' && line.text === 'POST https://app.test/api/save 500')).toBe(true);
    },
    30_000,
  );

  it(
    'names the step whose error ended the test on the page and in the summary, not an earlier failure the test caught',
    async () => {
      const fake = createFakeEngine({
        platform: 'web',
        locate: (expression) => (JSON.stringify(expression).includes('Banner') ? [] : [{ ref: { id: 'node-1', revision: '' }, role: 'button', name: 'Submit', states: { hidden: false } }]),
      });
      const suite = `import { test, expect } from 'e2e';

test.beforeEach(async ({ screen }) => {
  await screen.navigate('/');
});

test('tolerates a missing banner, then expects two buttons', async ({ screen }) => {
  try {
    await screen.getByRole('button', { name: 'Banner' }).waitFor({ timeout: 100 });
  } catch {
    // the banner is optional
  }
  await screen.getByRole('button', { name: 'Submit' }).tap();
  await expect(screen.getByRole('button')).toHaveCount(2, { timeout: 300 });
});
`;
      const { outcome, project } = await runProject(
        { 'tests/banner.e2e.ts': suite },
        {
          appUrl: FAKE_APP_URL,
          config: { targets: [{ name: 'fake', engine: fake.engine }], reporters: ['markdown'], actionTimeout: 300 } as E2EConfig,
        },
      );
      try {
        assertValidReport(outcome.report);
        const result = outcome.report.run.results[0]!;
        const attempt = result.attempts[0]!;
        expect(attempt.error?.code).toBe('ASSERTION_FAILED');
        expect(attempt.steps.map((step) => [step.api, step.status, step.error?.code])).toEqual([
          ['screen.navigate', 'passed', undefined],
          ['locator.waitFor', 'failed', 'LOCATOR_NOT_FOUND'],
          ['locator.tap', 'passed', undefined],
          ['expect.toHaveCount', 'failed', 'ASSERTION_FAILED'],
        ]);
        const [, waitFor, , count] = attempt.steps;
        expect(count!.source.line).not.toBe(waitFor!.source.line);
        const page = readTrace(project.dir, result.id)!;
        expect(page).toContain(`Look at: \`tests/banner.e2e.ts:${count!.source.line}\``);
        expect(page).toContain('2. ✗ `locator.waitFor`');
        expect(page).toContain('4. ✗ `expect.toHaveCount`');
        const summary = readFileSync(path.join(project.dir, '.e2e', 'summary.md'), 'utf8');
        expect(summary).toContain(`\`tests/banner.e2e.ts:${count!.source.line}\`\n\n**ASSERTION_FAILED** at step 4 of 4: \`expect.toHaveCount getByRole("button")\`, after `);
        expect(summary).not.toContain('locator.waitFor');
      } finally {
        project.cleanup();
      }
    },
    30_000,
  );

  it(
    'names the step of a call split across lines, whose error unwinds through the line above its call site',
    async () => {
      const fake = createFakeEngine({ platform: 'web' });
      const suite = `import { test, expect } from 'e2e';

test('split call', async ({ screen }) => {
  await screen.navigate('/');
  // A short stack falls back to the call site and never exercises the separate await line.
  const limit = Error.stackTraceLimit;
  try {
    Error.stackTraceLimit = 50;
    await expect(screen.getByRole('button', { name: 'Submit' }))
      .toHaveCount(2, { timeout: 300 });
  } finally {
    Error.stackTraceLimit = limit;
  }
});
`;
      const { outcome, project } = await runProject(
        { 'tests/split.e2e.mjs': suite },
        {
          appUrl: FAKE_APP_URL,
          config: { tests: 'tests/**/*.e2e.mjs', targets: [{ name: 'fake', engine: fake.engine }], reporters: ['markdown'], actionTimeout: 300 } as E2EConfig,
        },
      );
      try {
        const attempt = outcome.report.run.results[0]!.attempts[0]!;
        const count = attempt.steps[1]!;
        expect(count.error?.source).toEqual(attempt.error?.source);
        expect(count.source.line).not.toBe(attempt.error?.source?.line);
        const summary = readFileSync(path.join(project.dir, '.e2e', 'summary.md'), 'utf8');
        expect(summary).toContain('**ASSERTION_FAILED** at step 2 of 2: `expect.toHaveCount getByRole("button", name: "Submit")`, after ');
      } finally {
        project.cleanup();
      }
    },
    30_000,
  );

  it(
    'writes no page for a passing run by default',
    async () => {
      const fake = createFakeEngine({ platform: 'web' });
      const passing = SUITE.replace('toHaveCount(2', 'toHaveCount(1');
      const { outcome, project } = await runProject(
        { 'tests/save.e2e.ts': passing },
        { appUrl: FAKE_APP_URL, config: { targets: [{ name: 'fake', engine: fake.engine }] } as E2EConfig },
      );
      try {
        expect(outcome.status).toBe('passed');
        expect(outcome.report.run.results.map((result) => readTrace(project.dir, result.id))).toEqual([undefined]);
      } finally {
        project.cleanup();
      }
    },
    30_000,
  );

  it(
    'keeps the traces the mode asks for: none under off, a passing test under on, a retry under --trace on-first-retry',
    async () => {
      const suite = `import { test, expect } from 'e2e';

test('passes', async ({ screen }) => {
  await screen.navigate('/');
});

test('fails', async ({ screen }) => {
  await screen.navigate('/');
  throw new Error('nope');
});
`;
      const traced = async (config: Partial<E2EConfig>, runOptions: { trace?: 'on-first-retry' } = {}): Promise<string[]> => {
        const fake = createFakeEngine({ platform: 'web' });
        const { outcome, project } = await runProject(
          { 'tests/modes.e2e.ts': suite },
          { appUrl: FAKE_APP_URL, config: { targets: [{ name: 'fake', engine: fake.engine }], ...config } as E2EConfig, runOptions },
        );
        try {
          const finished = outcome.report.run.results.filter((result) => readTrace(project.dir, result.id) !== undefined);
          return finished.map((result) => result.titlePath.at(-1)!).toSorted();
        } finally {
          project.cleanup();
        }
      };
      expect(await traced({ trace: 'off' })).toEqual([]);
      expect(await traced({ trace: 'on' })).toEqual(['fails', 'passes']);
      expect(await traced({ retries: 1, trace: 'off' }, { trace: 'on-first-retry' })).toEqual(['fails']);
      expect(await traced({ trace: 'on-first-retry' })).toEqual([]);
    },
    60_000,
  );

  it(
    "writes each test's page once the test is finished, a serial group's with its last member, where a later test of the same run reads them, and tells the same again when the run ends",
    async () => {
      const suite = `import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test, expect } from 'e2e';

test('fails first', async ({ screen }) => {
  await screen.navigate('/');
  throw new Error('nope');
});

test.describe('group', { serial: true }, () => {
  test('fails in a group', async ({ screen }) => {
    await screen.navigate('/');
    throw new Error('nope');
  });
  test('is skipped after it', async () => {});
});

test('reads the pages of the tests before it', async () => {
  const results = path.join('.e2e', 'results');
  const pages = () => readdirSync(results).map((name) => path.join(results, name, 'trace.md')).filter((file) => existsSync(file));
  await expect.poll(() => pages().length, { timeout: 20_000 }).toBe(3);
  writeFileSync('pages-during-the-run.json', JSON.stringify(pages().map((file) => [file, readFileSync(file, 'utf8')])));
});
`;
      const { outcome, project } = await runProjectWithConfigFile({ 'tests/early.e2e.ts': suite }, { configSource: workerFakeConfigSource(1) });
      try {
        const reader = outcome.report.run.results.at(-1)!;
        expect(outcome.report.run.results.map((result) => result.status), JSON.stringify(reader.attempts.at(-1)?.error)).toEqual(['failed', 'failed', 'skipped', 'passed']);
        const during = JSON.parse(readFileSync(path.join(project.dir, 'pages-during-the-run.json'), 'utf8')) as [string, string][];
        const told = during.map(([file, text]) => ({ during: text.split('\n'), after: readFileSync(path.join(project.dir, file), 'utf8').split('\n') }));
        expect(told.map((page) => page.after[0]!).toSorted()).toEqual(['# ✗ fails first', '# ✗ group › fails in a group', '# ✗ group › is skipped after it']);
        for (const page of told) {
          expect(page.during.at(-2)).toMatch(/ · written while the run was still going; `report\.json` has the whole run once it ends<\/sub>$/);
          expect(page.after.at(-2)).toMatch(/ · the whole run is in `report\.json`<\/sub>$/);
          expect(page.during.slice(0, -2)).toEqual(page.after.slice(0, -2));
        }
      } finally {
        project.cleanup();
      }
    },
    60_000,
  );

  it(
    'carries on when a page cannot be written while the run is going: one notice, and the test after it still runs',
    async () => {
      const suite = `import { mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { test } from 'e2e';

for (const title of ['fails with its page path taken', 'fails the same way']) {
  test(title, async ({ screen }) => {
    await screen.navigate('/');
    const results = path.join('.e2e', 'results');
    for (const name of readdirSync(results)) mkdirSync(path.join(results, name, 'trace.md', 'in-the-way'), { recursive: true });
    throw new Error('nope');
  });
}

test('runs after them', async ({ screen }) => {
  await screen.navigate('/');
});
`;
      const events: RunEvent[] = [];
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      try {
        const { outcome, project } = await runProjectWithConfigFile(
          { 'tests/blocked.e2e.ts': suite },
          { configSource: workerFakeConfigSource(1), runOptions: { onEvent: (event) => void events.push(event) } },
        );
        project.cleanup();
        expect(outcome.report.run.results.map((result) => result.status)).toEqual(['failed', 'failed', 'passed']);
        expect([outcome.status, outcome.exitCode, outcome.report.run.errors]).toEqual(['failed', 1, []]);
        const notices = events.flatMap((event) => (event.type === 'notice' ? [event.message] : []));
        expect(notices).toEqual([expect.stringMatching(/^a trace page could not be written while the run was going: /)]);
        expect(stderr.mock.calls.map(([text]) => text)).toEqual([expect.stringMatching(/^e2e: the trace pages could not be written: /)]);
      } finally {
        stderr.mockRestore();
      }
    },
    60_000,
  );
});

function readTrace(dir: string, id: string): string | undefined {
  const results = path.join(dir, '.e2e', 'results');
  if (!existsSync(results)) return undefined;
  const name = readdirSync(results).find((entry) => entry.endsWith(`-${id.slice(0, 16)}`));
  const page = name === undefined ? undefined : path.join(results, name, 'trace.md');
  return page === undefined || !existsSync(page) ? undefined : readFileSync(page, 'utf8');
}
