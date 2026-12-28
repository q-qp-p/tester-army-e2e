import { builtExplore as explore } from '../helpers/built-explore.ts';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { defineTool } from '@e2e-dev/core/lib/agent/public';
import type { ExecutorExtension, StepExecutor } from '@e2e-dev/core/lib/agent/executor';
import { createProjectTools } from '@e2e-dev/core/lib/agent/default-agent';
import type { ExploreOptions, ExploreOutcome } from '../../src/explore/index.ts';
import { APP_LOG_TOOL_NAME, FINDING_TOOL_NAME } from '../../src/explore/executor.ts';
import { defineService, type RunEvent } from '../../src/index.ts';
import type { ModelInstance } from '@e2e-dev/core/lib/types';
import { installFakeLoopModel, loopCalls, nodeIdFor, type LoopCall, type LoopToolCall } from '../helpers/fake-loop-model.ts';
import { extracted, fakeCalls, installFakeModel, type FakeCall } from '../helpers/fake-model.ts';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { defineEngine } from '@e2e-dev/core/lib/engine/index';
import { createFakeEngine, startWith, stubEngine } from '../helpers/fake-engine.ts';
import { snapshot } from '../helpers/snapshot.ts';
import { assertValidReport } from '../helpers/report-schema.ts';
import { commitFiles, initRepo, runGit } from '../helpers/git-repo.ts';
import { counterTarget, createProject, webTarget, type FixtureProject } from '../helpers/run-project.ts';
import type { Target } from '../../src/types/project.ts';
import { web } from '@e2e-dev/web';
import { z } from 'zod';

const builtRunnerModule = '../../dist/runner.js';
const { explore: publicExplore, run: publicRun } = (await import(builtRunnerModule)) as typeof import('../../src/runner.ts');

type PlanAnswer = { decision: 'step'; title: string; instruction: string } | { decision: 'finish' | 'skip'; summary: string };

function installExploreModel(options: {
  plan: (call: FakeCall) => PlanAnswer;
  loop: (call: LoopCall) => readonly LoopToolCall[];
}): ModelInstance {
  const loop = installFakeLoopModel(options.loop) as ModelInstance & { doGenerate: (request: unknown) => Promise<unknown> };
  const single = installFakeModel((call) => ({ title: '', instruction: '', summary: '', ...options.plan(call) })) as ModelInstance & { doGenerate: (request: unknown) => Promise<unknown> };
  return {
    ...single,
    provider: 'fake',
    modelId: 'scripted-explore',
    doGenerate: (request: { tools?: readonly { name: string }[] }) =>
      request.tools?.some((tool) => tool.name === 'complete_step') === true ? loop.doGenerate(request) : single.doGenerate(request),
  } as ModelInstance;
}

const COUNTER_FINDING = {
  title: 'Counter starts at 0 with no label of what it counts',
  kind: 'issue',
  severity: 3,
  expected: 'The counter says what it counts',
  actual: 'output "Counter" reads 0',
  reproduction: ['Open the home page', 'Look at the counter next to Increment'],
};

async function runExplore(
  project: FixtureProject,
  target: Target,
  model: ModelInstance,
  options: Partial<ExploreOptions> = {},
): Promise<ExploreOutcome & { readonly notices: readonly string[] }> {
  const notices: string[] = [];
  const outcome = await explore({
    cwd: project.dir,
    rawConfig: {
      targets: [target],
      agents: { default: { model } },
      actionTimeout: 10_000,
    },
    goal: 'Explore the home page and find bugs',
    maxSteps: 2,
    timeoutMs: 180_000,
    notice: (message) => notices.push(message),
    ...options,
  });
  return Object.assign(outcome, { notices });
}

describe('e2e explore', () => {
  let app: FixtureApp;
  let project: FixtureProject;

  beforeAll(async () => {
    app = await startFixtureApp();
    project = createProject({});
  });

  afterAll(async () => {
    project?.cleanup();
    await app?.close();
  });

  it('asks for a plan before the outcome is visible and repairs an invalid closing assessment', async () => {
    const model = installExploreModel({
      plan: (call) => {
        if (!call.instruction.includes('The run must end now')) {
          return { decision: 'step', title: 'Counter', instruction: 'Check the counter' };
        }
        return { decision: 'finish', summary: call.prompt.includes('<previous-attempt-rejected>') ? 'The counter is visible.' : '' };
      },
      loop: () => [{ toolName: 'complete_step', input: { status: 'passed', summary: 'Checked the counter' } }],
    });
    const outcome = await runExplore(project, counterTarget('web'), model, { maxSteps: 1 });
    expect(outcome.report.run.explore).toMatchObject({ ended: 'step-limit', steps: [{ title: 'Counter' }], summary: 'The counter is visible.' });
    expect(fakeCalls).toHaveLength(3);
    for (const call of fakeCalls) {
      expect(call.schemaName).toBe('explore-plan-1');
      expect(call.schema).toMatchObject({
        type: 'object',
        additionalProperties: false,
        required: ['decision', 'title', 'instruction', 'summary'],
        properties: { decision: { enum: ['step', 'finish'] } },
      });
      expect(call.system).not.toContain('extract structured data');
      expect(call.prompt).not.toContain('"found"');
    }
    expect(fakeCalls[2]!.prompt).toContain('finishing needs an overall assessment');
    expect(fakeCalls[2]!.prompt).toMatch(/previous response: .*"decision":"finish"/);
    const closing = outcome.report.run.results[0]!.attempts[0]!.steps.at(-1)!;
    expect(closing.model).toMatchObject({ calls: 2, inputTokens: 200, outputTokens: 40 });
    expect(closing.events.filter((event) => event.kind === 'schema')).toMatchObject([{ name: 'explore-plan-1', code: 'MODEL_OUTPUT_INVALID' }]);
    assertValidReport(outcome.report);
  });

  it('keeps a screenshot per finding when the model reports two in one turn', async () => {
    const SECOND_FINDING = { ...COUNTER_FINDING, title: 'Increment button has no accessible description', severity: 2 };
    const model = installExploreModel({
      plan: (call) =>
        call.instruction.includes('(none yet')
          ? { decision: 'step', title: 'Counter', instruction: 'Look at the counter' }
          : { decision: 'finish', summary: 'Two defects on the home page.' },
      loop: (call) => {
        if (call.turn === 1) {
          return [
            { toolName: FINDING_TOOL_NAME, input: COUNTER_FINDING },
            { toolName: FINDING_TOOL_NAME, input: SECOND_FINDING },
          ];
        }
        return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'Looked' } }];
      },
    });
    const outcome = await runExplore(project, webTarget('web', app.url), model);
    const record = outcome.report.run.explore!;
    expect(record.findings.map((finding) => finding.title).toSorted()).toEqual([COUNTER_FINDING.title, SECOND_FINDING.title].toSorted());
    const artifacts = outcome.report.run.results[0]!.attempts[0]!.artifacts;
    const paths = record.findings.map((finding) => artifacts.find((artifact) => artifact.id === finding.artifactId)?.path);
    expect(paths.every((entry) => entry !== undefined)).toBe(true);
    expect(new Set(paths).size).toBe(2);
    expect(paths.map((entry) => entry!.split('/').at(-1)).toSorted((a, b) => (a ?? '').localeCompare(b ?? ''))).toEqual(['finding-1.png', 'finding-2.png']);
  });

  it('explores on a target whose grep and grepInvert would drop the goal, which is no test file', async () => {
    const model = installExploreModel({
      plan: () => ({ decision: 'finish', summary: 'Nothing to report.' }),
      loop: () => [{ toolName: 'complete_step', input: { status: 'passed', summary: 'Looked' } }],
    });
    const outcome = await runExplore(project, { ...webTarget('web', app.url), grep: /checkout/, grepInvert: /home/ }, model);
    expect(outcome.report.run.errors).toEqual([]);
    expect(outcome.report.run.explore).toMatchObject({ ended: 'finished', summary: 'Nothing to report.' });
  });

  it('reports a save whose request failed behind a success message, from the app log', async () => {
    const failed = `network error: POST ${app.url}/api/profile 500 Internal Server Error`;
    const reads: string[] = [];
    let reading = false;
    let reported = false;
    const model = installExploreModel({
      plan: (call) =>
        call.instruction.includes('(none yet')
          ? { decision: 'step', title: 'Profile', instruction: 'Save the profile' }
          : { decision: 'finish', summary: 'The profile save fails behind a success message.' },
      loop: (call) => {
        if (call.turn === 1) return [{ toolName: 'navigate', input: { url: `${app.url}/profile` } }];
        if (call.turn === 2) return [{ toolName: 'tap', input: { target: nodeIdFor(call.lastToolResult, /button "Save"/) } }];
        if (!call.toolResults.some((result) => result.includes('"Saved"'))) return [{ toolName: 'observe', input: {} }];
        if (reading) reads.push(call.lastToolResult);
        reading = false;
        const logged = reads.join('\n').split('\n').find((text) => text.includes(failed));
        if (logged !== undefined && !reported) {
          reported = true;
          return [{ toolName: FINDING_TOOL_NAME, input: { ...COUNTER_FINDING, title: 'Profile save fails but says Saved', actual: logged } }];
        }
        if (reads.at(-1)?.startsWith('Nothing new') === true) return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'Saved the profile' } }];
        reading = true;
        return [{ toolName: APP_LOG_TOOL_NAME, input: {} }];
      },
    });
    const outcome = await runExplore(project, webTarget('web', app.url), model, { trace: 'off' });

    expect(outcome.report.run.errors).toEqual([]);
    expect(outcome.explore.steps).toMatchObject([{ status: 'passed' }]);
    expect(reads).toHaveLength(2);
    expect(reads[0]).toContain(`- ${failed}`);
    expect(reads[0]).toContain('- console error: profile save failed with status 500');
    expect(reads[0]).not.toContain('saving the profile');
    expect(reads[1]).toBe('Nothing new in the app log since your last read.');
    expect(outcome.explore.findings).toMatchObject([{ title: 'Profile save fails but says Saved', actual: `- ${failed}` }]);
  }, 120_000);

  it('keeps its own timeout and ignores the config\'s maxDuration', async () => {
    const model = installExploreModel({
      plan: () => ({ decision: 'finish', summary: 'Nothing to report.' }),
      loop: () => [{ toolName: 'complete_step', input: { status: 'passed', summary: 'Looked' } }],
    });
    const outcome = await runExplore(project, counterTarget('web'), model, {
      rawConfig: {
        targets: [counterTarget('web')],
        agents: { default: { model } },
        actionTimeout: 10_000,
        maxDuration: 1,
      },
    });
    expect(outcome.report.run.errors).toEqual([]);
    expect(outcome.report.run.summary).toMatchObject({ interrupted: 0, skipped: 0 });
    expect(outcome.report.run.explore).toMatchObject({ ended: 'finished', summary: 'Nothing to report.' });
  });

  it('uses --output before checking for test files in the configured output', async () => {
    const source = 'tests/results/source.e2e.ts';
    const test = "import { test } from 'e2e'; test('source', () => {});\n";
    const fixture = createProject({ [source]: test });
    try {
      let plans = 0;
      const model = installExploreModel({
        plan: () => ++plans === 1
          ? { decision: 'step', title: 'Counter', instruction: 'Check the counter' }
          : { decision: 'finish', summary: 'Checked the counter.' },
        loop: () => [{ toolName: 'complete_step', input: { status: 'passed', summary: 'Checked the counter.' } }],
      });
      const outcome = await explore({
        cwd: fixture.dir,
        rawConfig: { targets: [counterTarget('web')], agents: { default: { model } }, tests: '**/*.e2e.ts', output: 'tests' },
        output: 'test-results',
        maxSteps: 1,
      });
      expect(outcome.exitCode, JSON.stringify(outcome.report.run.errors)).toBe(0);
      expect(outcome.reportPath).toBe(path.join(fixture.dir, 'test-results', 'report.json'));
      expect(readFileSync(path.join(fixture.dir, source), 'utf8')).toBe(test);
    } finally {
      fixture.cleanup();
    }
  });

  it('plans steps, records the finding with its evidence, and fails the run for the issue', async () => {
    const planPrompts: string[] = [];
    const model = installExploreModel({
      plan: (call) => {
        planPrompts.push(call.instruction);
        if (planPrompts.length === 1) return { decision: 'step', title: 'Counter', instruction: 'Tap Increment once and check the counter' };
        return { decision: 'finish', summary: 'The counter works but says nothing about what it counts.' };
      },
      loop: (call) => {
        if (call.turn === 1) return [{ toolName: 'tap', input: { target: nodeIdFor(call.prompt, /button "Increment"/) } }];
        if (call.turn === 2) return [{ toolName: FINDING_TOOL_NAME, input: COUNTER_FINDING }];
        return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'Counter went to 1' } }];
      },
    });
    const outcome = await runExplore(project, webTarget('web', app.url), model);

    expect(outcome.report.run.errors).toEqual([]);
    expect(planPrompts).toHaveLength(2);
    expect(planPrompts[0]).toContain('Goal: Explore the home page and find bugs');
    expect(planPrompts[1]).toContain('1. [passed] Counter — Counter went to 1');
    expect(planPrompts[1]).toContain(`- [issue, severity 3] ${COUNTER_FINDING.title}`);
    expect(outcome.exitCode).toBe(1);
    expect(outcome.status).toBe('failed');
    assertValidReport(outcome.report);
    const record = outcome.report.run.explore!;
    expect(record).toMatchObject({
      goal: 'Explore the home page and find bugs',
      budgets: { maxSteps: 2, timeoutMs: 180_000 },
      ended: 'finished',
      summary: 'The counter works but says nothing about what it counts.',
    });
    expect(record.steps).toHaveLength(1);
    expect(record.steps[0]).toMatchObject({ index: 1, title: 'Counter', status: 'passed', summary: 'Counter went to 1' });
    expect(record.findings).toHaveLength(1);
    const finding = record.findings[0]!;
    expect(finding).toMatchObject({ step: 1, kind: 'issue', severity: 3, title: COUNTER_FINDING.title, path: '/' });
    expect(finding.observationRevision).toBeDefined();

    expect(outcome.report.run.results).toHaveLength(1);
    const result = outcome.report.run.results[0]!;
    expect(result.file).toBe('explore');
    const attempt = result.attempts[0]!;
    const evidence = attempt.artifacts.find((artifact) => artifact.id === finding.artifactId);
    expect(evidence).toMatchObject({ kind: 'screenshot', mediaType: 'image/png', producer: { kind: 'step' } });
    expect(evidence!.path).toMatch(/^explore-the-home-page-and-find-bugs-[0-9a-f]{16}\/attempt-1\/finding-1\.png$/);
    expect(existsSync(path.join(project.dir, '.e2e', 'results', ...evidence!.path!.split('/')))).toBe(true);
    expect(attempt.steps.find((step) => step.api === 'agent.act')!.artifacts).toContain(finding.artifactId);
    expect(result.titlePath).toEqual(['Explore the home page and find bugs']);
    expect(result.attempts.at(-1)!.error?.message).toContain('exploration found 1 issue(s)');
    expect(result.attempts[0]!.steps.map((step) => step.api)).toEqual(['app.open', 'agent.extract', 'agent.act', 'agent.extract']);
    expect(loopCalls[0]!.toolNames).toContain(FINDING_TOOL_NAME);
    expect(fakeCalls[0]!.prompt).toContain('Test: Explore the home page and find bugs');
    const written = JSON.parse(readFileSync(path.join(project.dir, '.e2e', 'report.json'), 'utf8')) as typeof outcome.report;
    expect(written.run.explore).toEqual(record);
  }, 120_000);

  it('plans from the change since --changed-since in every call\'s context, defaulting the goal to it, and records the change', async () => {
    const changed = createProject({ 'README.md': 'app\n', '.gitignore': '.e2e/\n' });
    try {
      initRepo(changed.dir);
      commitFiles(changed.dir, {}, 'project');
      runGit(changed.dir, 'branch', '--quiet', 'base');
      const large = Array.from({ length: 20 }, (_, index) => [`src/page-${index}.tsx`, '<p>row</p>\n'.repeat(60)]);
      commitFiles(changed.dir, { 'src/counter.tsx': '<output>{count}</output>\n', ...Object.fromEntries(large) }, 'Show the counter value');
      const planCalls: FakeCall[] = [];
      const model = installExploreModel({
        plan: (call) => {
          planCalls.push(call);
          return planCalls.length === 1
            ? { decision: 'step', title: 'Counter', instruction: 'Look at the counter' }
            : { decision: 'finish', summary: 'The changed counter renders.' };
        },
        loop: () => [{ toolName: 'complete_step', input: { status: 'passed', summary: 'Looked' } }],
      });
      const env = { ...process.env, GITHUB_ACTIONS: undefined, GITLAB_CI: 'true', CI_MERGE_REQUEST_IID: '5', CI_MERGE_REQUEST_TITLE: 'Show the counter', CI_MERGE_REQUEST_DESCRIPTION: 'The home page shows the count.' };
      const outcome = await runExplore(changed, counterTarget('web'), model, { goal: undefined, changedSince: 'base', env });
      expect(planCalls[0]!.system).toContain('<change>\nChanged since');
      expect(planCalls[0]!.system).toContain('files.\n\nPull request !5: Show the counter\n  The home page shows the count.\n\nCommit messages, newest first:\n- Show the counter value');
      expect(planCalls[0]!.instruction).toContain('Goal: Explore what this change affects and find bugs in it');
      expect(planCalls[0]!.instruction).toContain('Plan from the code change between <change> and </change> in the context.');
      expect(planCalls[0]!.instruction).not.toContain('<output>{count}</output>');
      expect(planCalls[0]!.system).toContain('- Show the counter value');
      expect(planCalls[0]!.system).toContain('src/counter.tsx (+1 -0; full patch below)\n@@ -0,0 +1 @@\n+<output>{count}</output>');
      expect(loopCalls.at(-1)!.system).toContain('src/counter.tsx (+1 -0; full patch below)');
      expect(outcome.report.run.explore!.change).toEqual({ base: runGit(changed.dir, 'rev-parse', 'base'), files: 21 });
      expect(outcome.report.run.changes).toBeUndefined();
      const labels = outcome.report.run.results[0]!.attempts[0]!.steps.map((step) => step.label);
      expect(labels.every((label) => !label.includes('<output>{count}</output>'))).toBe(true);
      assertValidReport(outcome.report);
      const unchanged = await runExplore(changed, counterTarget('web'), model, { goal: undefined, changedSince: 'HEAD' });
      expect(unchanged.notices).toContain('no files changed since HEAD');
      expect(unchanged.explore.goal).toBe('Explore what this change affects and find bugs in it');
      expect(unchanged.explore.change).toEqual({ base: runGit(changed.dir, 'rev-parse', 'HEAD'), files: 0 });
      expect(planCalls.at(-1)!.system).toContain(`<change>\nNo files changed since ${runGit(changed.dir, 'rev-parse', '--short=7', 'HEAD')}.\n</change>`);
      await expect(runExplore(changed, counterTarget('web'), model, { changedSince: 'no-such-ref' })).rejects.toMatchObject({ code: 'INVALID_CHANGED_SINCE' });
      await expect(runExplore(changed, counterTarget('web'), model, { changedSince: '--output=/tmp/x' })).rejects.toMatchObject({
        code: 'INVALID_CHANGED_SINCE',
        message: '--changed-since must name a git ref, such as origin/main; got "--output=/tmp/x"',
      });
    } finally {
      changed.cleanup();
    }
  }, 120_000);

  it('passes when the planner skips a change with nothing a user can see, and offers no skip without a change or with a goal', async () => {
    const changed = createProject({ 'README.md': 'app\n', '.gitignore': '.e2e/\n' });
    try {
      initRepo(changed.dir);
      commitFiles(changed.dir, {}, 'project');
      runGit(changed.dir, 'branch', '--quiet', 'base');
      commitFiles(changed.dir, { 'README.md': 'app, documented\n' }, 'Document the app');
      const model = installExploreModel({
        plan: () => ({ decision: 'skip', summary: 'Only README.md changed: documentation, nothing a user sees.' }),
        loop: () => [{ toolName: 'complete_step', input: { status: 'passed', summary: 'Looked' } }],
      });
      const skipped = await runExplore(changed, counterTarget('web'), model, { goal: undefined, changedSince: 'base' });
      expect(skipped).toMatchObject({ status: 'passed', exitCode: 0 });
      expect(skipped.report.run.explore).toMatchObject({ ended: 'skipped', steps: [], findings: [], summary: 'Only README.md changed: documentation, nothing a user sees.' });
      assertValidReport(skipped.report);
      const empty = await runExplore(changed, counterTarget('web'), model, { goal: undefined, changedSince: 'HEAD' });
      expect(empty.report.run.explore).toMatchObject({ ended: 'skipped', change: { files: 0 } });
      for (const options of [{}, { goal: 'Check the counter', changedSince: 'base' }]) {
        const explored = await runExplore(changed, counterTarget('web'), model, options);
        expect(explored.report.run.explore!.ended).not.toBe('skipped');
        expect(explored.report.run.explore!.steps.map((step) => step.title)).toEqual(['Survey the app']);
      }
      writeFileSync(path.join(changed.dir, 'README.md'), 'app, edited locally\n');
      const dirty = await runExplore(changed, counterTarget('web'), model, { goal: undefined, changedSince: 'base' });
      expect(dirty.report.run.explore!.ended).not.toBe('skipped');
    } finally {
      changed.cleanup();
    }
  }, 120_000);

  it('passes with warnings only', async () => {
    let plans = 0;
    const model = installExploreModel({
      plan: () => {
        plans += 1;
        return plans === 1
          ? { decision: 'step', title: 'Menu', instruction: 'Open the menu' }
          : { decision: 'finish', summary: 'Only polish items.' };
      },
      loop: (call) => {
        if (call.turn === 1) return [{ toolName: FINDING_TOOL_NAME, input: { ...COUNTER_FINDING, kind: 'warning', severity: 1 } }];
        return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'Menu toggles' } }];
      },
    });
    const outcome = await runExplore(project, counterTarget('web'), model);
    expect(outcome.exitCode).toBe(0);
    expect(outcome.status).toBe('passed');
    expect(outcome.report.run.explore!.findings[0]).toMatchObject({ kind: 'warning', severity: 1 });
    expect(outcome.notices).toEqual([]);
  }, 120_000);

  it("starts the config's services before it explores and stops them after", async () => {
    const events: string[] = [];

    const model = installExploreModel({
      plan: () => {
        events.push('plan');

        return { decision: 'finish', summary: 'Looked around.' };
      },
      loop: () => [{ toolName: 'complete_step', input: { status: 'passed', summary: 'unused' } }],
    });

    const outcome = await runExplore(project, counterTarget('web'), model, {
      rawConfig: {
        targets: [counterTarget('web')],
        agents: { default: { model } },
        services: {
          inbox: defineService({
            async *start() {
              events.push('start inbox');
              yield {};
              events.push('stop inbox');
            },
          }),
        },
      },
    });

    expect(outcome.report.run.errors).toEqual([]);
    expect(events).toEqual(['start inbox', 'plan', 'stop inbox']);
  }, 120_000);

  it("gives a tool factory the config's services while it explores", async () => {
    let plans = 0;

    const model = installExploreModel({
      plan: () => {
        plans += 1;

        return plans === 1 ? { decision: 'step', title: 'Inbox', instruction: 'Read the inbox' } : { decision: 'finish', summary: 'Read the inbox.' };
      },
      loop: (call) =>
        call.toolResults.length === 0
          ? [{ toolName: 'read_inbox', input: {} }]
          : [{ toolName: 'complete_step', input: { status: 'passed', summary: 'read it' } }],
    });

    const outcome = await runExplore(project, counterTarget('web'), model, {
      rawConfig: {
        targets: [counterTarget('web')],
        services: {
          inbox: defineService({
            async *start() {
              yield { latest: (to: string) => `code for ${to}` };
            },
          }),
        },
        agents: {
          default: {
            model,
            tools: {
              read_inbox: ({ services }) => {
                const inbox = services['inbox'] as { latest(to: string): Promise<string> };

                return defineTool({ description: 'reads the inbox', inputSchema: z.object({}), execute: () => inbox.latest('ada') }, { mutates: false });
              },
            },
          },
        },
      },
    });

    expect(outcome.report.run.errors).toEqual([]);
    expect(loopCalls.at(-1)!.toolResults).toContain('code for ada');
  }, 120_000);

  it('redacts a registered secret value the goal spells out from the title, artifact names, report, and model input', async () => {
    const value = 'goal-Secret-5Tq8Wz';
    const goal = `Explore the home page with key ${value}`;
    let plans = 0;
    const model = installExploreModel({
      plan: () => {
        plans += 1;
        return plans === 1
          ? { decision: 'step', title: 'Counter', instruction: 'Look at the counter' }
          : { decision: 'finish', summary: 'One issue.' };
      },
      loop: (call) =>
        call.turn === 1
          ? [{ toolName: FINDING_TOOL_NAME, input: COUNTER_FINDING }]
          : [{ toolName: 'complete_step', input: { status: 'passed', summary: 'Looked' } }],
    });
    const outcome = await explore({
      cwd: project.dir,
      rawConfig: {
        targets: [{ name: 'web', engine: web({ app: { url: app.url } }) }] as never,
        agents: { default: { model } },
        secrets: { probe: value },
      },
      goal,
      maxSteps: 1,
      timeoutMs: 180_000,
    });
    const result = outcome.report.run.results[0]!;
    expect(result.titlePath).toEqual(['Explore the home page with key <secret:probe>']);
    expect(outcome.report.run.explore!.goal).toBe('Explore the home page with key <secret:probe>');
    expect(fakeCalls[0]!.prompt).toContain('Test: Explore the home page with key <secret:probe>');
    expect(loopCalls.length).toBeGreaterThan(0);
    expect(loopCalls[0]!.prompt).toContain('Test: Explore the home page with key <secret:probe>');
    const paths = result.attempts[0]!.artifacts.map((artifact) => artifact.path ?? '');
    expect(paths.some((entry) => entry.startsWith('explore-the-home-page-with-key-secret-'))).toBe(true);
    expect(JSON.stringify([outcome.report, fakeCalls, loopCalls])).not.toContain(value);
    expect(readFileSync(path.join(project.dir, '.e2e', 'report.json'), 'utf8')).not.toContain(value);

    const long = `${'a'.repeat(2_000 - value.length - 1)} ${value}`;
    await expect(
      explore({
        cwd: project.dir,
        rawConfig: {
          targets: [{ name: 'web', engine: web({ app: { url: app.url } }) }] as never,
          agents: { default: { model } },
          secrets: { 'a-long-secret-name': value },
        },
        goal: long,
      }),
    ).rejects.toThrow('the goal must be at most 2000 characters with its secret values redacted, got 2009');
  }, 120_000);

  it('redacts a registered secret value the planner and finding tool echo into the exploration record', async () => {
    const value = 'echoed-Secret-73Kq9W';
    let plans = 0;
    const model = installExploreModel({
      plan: () => {
        plans += 1;
        return plans === 1
          ? { decision: 'step', title: `Found ${value}`, instruction: `Check that ${value} is hidden` }
          : { decision: 'finish', summary: `Done with ${value}.` };
      },
      loop: (call) =>
        call.turn === 1
          ? [{
              toolName: FINDING_TOOL_NAME,
              input: {
                ...COUNTER_FINDING,
                title: `Counter shows ${value}`,
                expected: `No ${value}`,
                actual: `Output ${value}`,
                reproduction: [`Open ${value}`],
              },
            }]
          : [{ toolName: 'complete_step', input: { status: 'passed', summary: `Saw ${value}` } }],
    });
    const outcome = await explore({
      cwd: project.dir,
      rawConfig: {
        targets: [{ name: 'web', engine: web({ app: { url: app.url } }) }] as never,
        agents: { default: { model } },
        secrets: { probe: value },
      },
      goal: 'Explore the home page',
      maxSteps: 1,
      timeoutMs: 180_000,
    });
    const record = outcome.report.run.explore!;
    expect(record.steps[0]).toMatchObject({
      title: 'Found <secret:probe>',
      instruction: 'Check that <secret:probe> is hidden',
      summary: 'Saw <secret:probe>',
    });
    expect(record.findings[0]).toMatchObject({
      title: 'Counter shows <secret:probe>',
      expected: 'No <secret:probe>',
      actual: 'Output <secret:probe>',
      reproduction: ['Open <secret:probe>'],
    });
    expect(record.summary).toBe('Done with <secret:probe>.');
    expect(loopCalls[0]!.prompt).toContain('Check that <secret:probe> is hidden');
    expect(JSON.stringify([outcome.report, loopCalls])).not.toContain(value);
    expect(readFileSync(path.join(project.dir, '.e2e', 'report.json'), 'utf8')).not.toContain(value);
  }, 120_000);

  it('says to pass --video on when a retry mode would record nothing, explore running once', async () => {
    const model = installExploreModel({
      plan: () => ({ decision: 'finish', summary: 'Nothing here.' }),
      loop: () => [{ toolName: 'complete_step', input: { status: 'passed', summary: 'unused' } }],
    });
    const runNotices: string[] = [];
    await runExplore(project, counterTarget('web'), model, {
      video: 'on-first-retry',
      onEvent: (event) => {
        if (event.type === 'notice' && event.target === 'run') runNotices.push(event.message);
      },
    });
    expect(runNotices).toEqual([
      "video: 'on-first-retry' records retries only, and explore runs its goal once, so no videos will be recorded; pass --video on",
    ]);
  }, 120_000);

  it.each([
    { firstStatus: 'blocked', expectedStatus: 'blocked', exitCode: 3 },
    { firstStatus: 'passed', expectedStatus: 'passed', exitCode: 0 },
  ] as const)('reports $expectedStatus when the first charter $firstStatus and the second was blocked', async ({ firstStatus, expectedStatus, exitCode }) => {
    let plans = 0;
    const model = installExploreModel({
      plan: () => {
        plans += 1;
        if (plans === 1) return { decision: 'step', title: 'Catalog', instruction: 'Explore the catalog' };
        if (plans === 2) return { decision: 'step', title: 'Account', instruction: 'Explore the account' };
        return { decision: 'finish', summary: 'Account was unavailable; no product issues were confirmed.' };
      },
      loop: () => [{
        toolName: 'complete_step',
        input: plans === 1 && firstStatus === 'passed'
          ? { status: 'passed', summary: 'Catalog is reachable' }
          : { status: 'blocked', summary: 'Required service is unavailable', errorCode: 'ENVIRONMENT_UNAVAILABLE' },
      }],
    });
    const outcome = await runExplore(project, counterTarget('web'), model);
    expect(outcome.status).toBe(expectedStatus);
    expect(outcome.exitCode).toBe(exitCode);
    expect(outcome.explore.steps.map((step) => step.status)).toEqual([firstStatus, 'blocked']);
    expect(outcome.explore.findings).toEqual([]);
    const attempt = outcome.report.run.results[0]!.attempts[0]!;
    expect(attempt.steps.filter((step) => step.api === 'agent.act').map((step) => step.status)).toEqual([firstStatus, 'blocked']);
    const unavailable = expect.objectContaining({ code: 'ENVIRONMENT_UNAVAILABLE', message: expect.stringContaining('Required service is unavailable') });
    expect(attempt.error).toEqual(expectedStatus === 'blocked' ? unavailable : undefined);
    assertValidReport(outcome.report);
  }, 120_000);

  it('explores the first of several targets, opening its app first, and rejects a config that does not resolve before anything starts', async () => {
    const model = installExploreModel({
      plan: () => ({ decision: 'finish', summary: 'Looked around.' }),
      loop: () => [{ toolName: 'complete_step', input: { status: 'passed', summary: 'unused' } }],
    });
    const notices: string[] = [];
    const outcome = await explore({
      cwd: project.dir,
      rawConfig: {
        targets: [{ engine: createFakeEngine({ platform: 'web' }).engine }, counterTarget('second')],
        agents: { default: { model } },
      },
      goal: 'Look around',
      maxSteps: 1,
      timeoutMs: 180_000,
      notice: (message) => notices.push(message),
    });
    expect(notices).toEqual(['exploring target "web"; pass --target to explore another']);
    expect(outcome.report.run.results.map((result) => result.targetId)).toEqual(['web']);
    expect(outcome.report.run.results[0]!.attempts[0]!.steps[0]!.api).toBe('app.open');

    const config = { targets: [{ name: 'web', engine: web({ app: { url: app.url } }) }] as never, agents: { default: { model } } };
    await expect(explore({ cwd: project.dir, rawConfig: { ...config, reporters: 'json' as never }, goal: 'Look around' })).rejects.toMatchObject({
      code: 'INVALID_CONFIG',
      message: /reporters must be an array/,
    });
    await expect(explore({ cwd: project.dir, rawConfig: config, target: 'nope' })).rejects.toMatchObject({
      code: 'UNKNOWN_TARGET',
      message: /unknown target ID "nope"; the config declares "web"/,
    });
  }, 120_000);

  it('never observes the previous screen when the engine cannot open the configured URL', async () => {
    const observe = vi.fn(async () => snapshot([]));
    const engine = defineEngine({ name: 'observer', platform: 'custom', version: '1', appIdentity: () => 'observer', start: startWith({ observe, baseUrl: app.url }) });
    const model = installExploreModel({ plan: () => ({ decision: 'finish', summary: 'Done.' }), loop: () => [] });
    const outcome = await explore({
      cwd: project.dir,
      rawConfig: { targets: [{ name: 'observer', engine }], agents: { default: { model } } },
      notice: () => {},
    });
    expect(outcome.report.run.results[0]!.attempts[0]!.error?.code).toBe('UNSUPPORTED_CAPABILITY');
    expect(observe).not.toHaveBeenCalled();
  });

  it("launches a device target's pinned app before the planner's first look", async () => {
    const model = installExploreModel({
      plan: () => ({ decision: 'finish', summary: 'Looked around.' }),
      loop: () => [{ toolName: 'complete_step', input: { status: 'passed', summary: 'unused' } }],
    });
    const fake = createFakeEngine({ device: true, scene: () => [{ id: 'greet', role: 'button', name: 'Greet' }], platform: 'ios' });
    const outcome = await explore({
      cwd: project.dir,
      rawConfig: { targets: [{ name: 'device', engine: fake.engine }] as never, agents: { default: { model } } },
      goal: 'Look around',
      maxSteps: 1,
      timeoutMs: 180_000,
      notice: () => {},
    });
    expect(outcome.report.run.results[0]!.attempts[0]!.steps.map((step) => step.api)).toEqual(['app.open', 'agent.extract']);
    const methods = fake.operations.map((operation) => operation.method);
    expect(methods.indexOf('restart')).toBeGreaterThan(-1);
    expect(methods.indexOf('restart')).toBeLessThan(methods.indexOf('observe'));
  }, 120_000);

  it('runs as the agent --agent names, built from it, keeps the other agents, and rejects an unknown name before anything starts', async () => {
    let plans = 0;
    const seen: string[][] = [];
    const model = installExploreModel({
      plan: () => {
        plans += 1;
        return plans === 1 ? { decision: 'step', title: 'Look', instruction: 'Look around' } : { decision: 'finish', summary: 'Seen everything there was.' };
      },
      loop: (call) => {
        seen.push([...call.toolNames]);
        if (call.turn === 1) return [{ toolName: 'ping', input: {} }];
        return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'looked' } }];
      },
    });
    const ping = defineTool({ description: 'answers pong', inputSchema: z.object({}), execute: async () => 'pong' }, { mutates: false });
    const notices: string[] = [];
    const outcome = await explore({
      cwd: project.dir,
      rawConfig: {
        targets: [counterTarget('web')],
        agents: { default: { model }, ux: { model, tools: { ping } } },
      },
      goal: 'Look around',
      agent: 'ux',
      maxSteps: 1,
      timeoutMs: 180_000,
      notice: (message) => notices.push(message),
    });
    expect(outcome.status).toBe('passed');
    expect(notices).toEqual(['exploring with agent "ux"']);
    const steps = outcome.report.run.results[0]!.attempts[0]!.steps.filter((step) => step.api.startsWith('agent.'));
    expect(steps.length).toBeGreaterThan(0);
    expect(steps.map((step) => step.agent)).toEqual(steps.map(() => 'ux'));
    expect(seen[0]).toContain('ping');
    expect(seen[0]).toContain(FINDING_TOOL_NAME);
    expect(loopCalls.at(-1)!.toolResults).toContain('pong');

    await expect(
      explore({ cwd: project.dir, rawConfig: { targets: [{ name: 'web', engine: web({ app: { url: app.url } }) }] as never, agents: { default: { model } } }, agent: 'nope' }),
    ).rejects.toMatchObject({ code: 'INVALID_CONFIG', message: 'unknown agent "nope"; configured: default' });
  }, 120_000);

  it('rejects an agent with no model before anything starts, naming it, a custom executor that brought none included', async () => {
    const custom: StepExecutor = { name: 'math-brain', runStep: async () => ({ status: 'passed', summary: 'never runs' }) };
    const rawConfig = {
      targets: [{ name: 'web', engine: web({ app: { url: app.url } }) }] as never,
      agents: { default: { model: installExploreModel({ plan: () => ({ decision: 'finish', summary: '' }), loop: () => [] }) }, custom: { executor: custom } },
    };
    const notices: string[] = [];
    await expect(explore({ cwd: project.dir, rawConfig, agent: 'custom', notice: (message) => notices.push(message) })).rejects.toMatchObject({
      code: 'MODEL_UNAVAILABLE',
      message: expect.stringContaining('explore runs the built-in agent, which requires a model, and agents.custom has none'),
    });
    expect(notices).toContain('agents.custom is a custom executor ("math-brain"); explore runs the built-in agent instead');
  }, 60_000);

  it('replaces a custom executor with the built-in agent on the model it brought, and is blocked when nothing is explored', async () => {
    const model = installExploreModel({
      plan: () => ({ decision: 'finish', summary: 'Nothing here.' }),
      loop: () => [{ toolName: 'complete_step', input: { status: 'passed', summary: 'unused' } }],
    });
    const custom: StepExecutor = { name: 'house-brain', model, runStep: async () => ({ status: 'passed', summary: 'never runs' }) };
    const notices: string[] = [];
    const outcome = await explore({
      cwd: project.dir,
      rawConfig: { targets: [counterTarget('web')], agents: { default: { executor: custom } } },
      goal: 'Explore the home page and find bugs',
      maxSteps: 2,
      timeoutMs: 180_000,
      notice: (message) => notices.push(message),
    });
    expect(outcome.status).toBe('blocked');
    expect(outcome.report.run.explore).toMatchObject({ ended: 'finished', steps: [], findings: [] });
    expect(outcome.report.run.results[0]!.attempts[0]!.error?.code).toBe('AUTOMATION_UNSUPPORTED');
    expect(notices).toEqual(['agents.default is a custom executor ("house-brain"); explore runs the built-in agent instead, with the model that executor brought']);
  }, 120_000);

  it('explores on a custom executor that takes an extension and answers the planner, with no model configured', async () => {
    const questions: string[] = [];
    const extensions: ExecutorExtension[] = [];
    const steps: string[] = [];
    const logReads: unknown[] = [];
    const brain = (extension: ExecutorExtension | undefined): StepExecutor => ({
      name: 'house-brain',
      runStep: async (context) => {
        steps.push(context.step.instruction);
        const tools = createProjectTools(Object.create(context) as typeof context, extension?.tools ?? {});
        const spread = createProjectTools({ ...context }, extension?.tools ?? {});
        await tools[FINDING_TOOL_NAME]!.execute!(COUNTER_FINDING as never, { toolCallId: 'call-1', messages: [] } as never);
        for (const offered of [tools, spread]) logReads.push(await offered[APP_LOG_TOOL_NAME]!.execute!({} as never, { toolCallId: 'call-2', messages: [] } as never));
        return { status: 'passed', summary: 'Looked at the counter' };
      },
      answer: async (question) => {
        questions.push(question.prompt);
        if (questions.length === 1) return { text: '{"found":false,"value":null,"missing":null}' };
        const plan = questions.length === 2
          ? { decision: 'step', title: 'Counter', instruction: 'Look at the counter', summary: '' }
          : extracted({ decision: 'finish', title: '', instruction: '', summary: 'One defect.' });
        return { text: JSON.stringify(plan), modelId: 'house-1' };
      },
      extend: (added) => {
        extensions.push(added);
        return brain(added);
      },
    });
    const notices: string[] = [];
    const outcome = await explore({
      cwd: project.dir,
      rawConfig: { targets: [counterTarget('web')], agents: { default: { executor: brain(undefined) } } },
      goal: 'Explore the home page and find bugs',
      maxSteps: 2,
      timeoutMs: 180_000,
      notice: (message) => notices.push(message),
    });
    expect(notices).toEqual([]);
    expect(steps).toEqual(['Look at the counter']);
    expect(extensions).toHaveLength(1);
    expect(extensions[0]!.system).toContain('Exploration mode');
    expect(Object.keys(extensions[0]!.tools ?? {})).toEqual([FINDING_TOOL_NAME, APP_LOG_TOOL_NAME]);
    expect(logReads).toEqual(Array.from({ length: 2 }, () => 'This engine does not record an app log; do not call read_app_log again.'));
    expect(questions).toHaveLength(3);
    expect(questions[0]).toContain('Response schema (JSON Schema):');
    expect(questions[0]).not.toContain('"found"');
    expect(questions[1]).toContain('previous response: {"found":false,"value":null,"missing":null}');
    expect(questions[1]).not.toContain('say why in "missing"');
    expect(outcome.report.run.explore).toMatchObject({ ended: 'finished', findings: [{ title: COUNTER_FINDING.title, step: 1 }] });
    expect(outcome.report.run.explore!.steps.map((step) => step.title)).toEqual(['Counter']);
    assertValidReport(outcome.report);
  }, 120_000);

  it('rejects a custom executor that takes an extension but answers no question, when no model plans for it', async () => {
    const custom: StepExecutor = { name: 'mute-brain', runStep: async () => ({ status: 'passed', summary: 'never runs' }), extend: () => custom };
    await expect(
      explore({ cwd: project.dir, rawConfig: { targets: [{ name: 'web', engine: web({ app: { url: app.url } }) }] as never, agents: { default: { executor: custom } } } }),
    ).rejects.toMatchObject({
      code: 'MODEL_UNAVAILABLE',
      message: expect.stringContaining('explore plans each step with a model, which the executor "mute-brain" does not answer for, and agents.default has none'),
    });
  }, 60_000);

  it('lets the explorer sign in with a configured credential through type_secret, never seeing the password', async () => {
    const planPrompts: string[] = [];
    let fillResult: string | undefined;
    const model = installExploreModel({
      plan: (call) => {
        planPrompts.push(call.instruction);
        return planPrompts.length === 1 ? { decision: 'step', title: 'Sign in', instruction: 'Fill the password for the ada account' } : { decision: 'finish', summary: 'The password field takes the credential.' };
      },
      loop: (call) => {
        if (call.turn === 1) return [{ toolName: 'type_secret', input: { target: nodeIdFor(call.prompt, /textbox "Password"/), name: 'ada.password' } }];
        fillResult = call.lastToolResult;
        return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'Filled the password' } }];
      },
    });
    const outcome = await explore({
      cwd: project.dir,
      rawConfig: {
        targets: [{ name: 'web', engine: web({ app: { url: app.url } }) }] as never,
        agents: { default: { model } },
        credentials: { ada: { username: 'ada@example.test', password: 'bookworm' } },
      },
      goal: 'Sign in and look around',
      maxSteps: 1,
      timeoutMs: 180_000,
    });
    expect(outcome.report.run.errors).toEqual([]);
    expect(outcome.status).toBe('passed');
    expect(planPrompts[0]).toContain('- ada (username: ada@example.test)');
    expect(loopCalls[0]!.toolNames).toContain('type_secret');
    expect(loopCalls[0]!.prompt).toContain('"kind":"secret","name":"ada.password"');
    expect(fillResult).toContain('Filled secret "ada.password"');
    expect(planPrompts.join('\n')).not.toContain('bookworm');
    expect(loopCalls.map((call) => call.prompt).join('\n')).not.toContain('bookworm');
  }, 120_000);

  it('rejects a goal past the ceiling, a budget out of range, and a credential inventory that would not fit a step before anything starts', async () => {
    const resolvable = { targets: [{ engine: stubEngine('web') }] };
    await expect(explore({ cwd: project.dir, rawConfig: resolvable, goal: 'x'.repeat(2_001) })).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
    await expect(explore({ cwd: project.dir, rawConfig: resolvable, maxSteps: 101 })).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
    await expect(explore({ cwd: project.dir, rawConfig: resolvable, timeoutMs: 7_200_001 })).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
    await expect(explore({ cwd: project.dir, rawConfig: resolvable, maxSteps: 100, timeoutMs: 7_200_000 })).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
    const credentials = Object.fromEntries(
      Array.from({ length: 400 }, (_, i) => [`account-${String(i)}`, { username: `${'u'.repeat(200)}@example.test`, password: 'password' }]),
    );
    await expect(
      explore({ cwd: project.dir, rawConfig: { targets: [{ name: 'web', engine: web({ app: { url: app.url } }) }] as never, credentials } }),
    ).rejects.toMatchObject({ code: 'INVALID_CONFIG', message: expect.stringContaining('400 account(s) serialize to') });
  });
});

describe('e2e explore --session', () => {
  const files = {
    'tests/acted.setup.e2e.ts': `import { test } from 'e2e';
test.setup('has the agent save the marker', { sessions: ['acted'] }, async ({ screen, agent, session }) => {
  await screen.navigate('/storage');
  await agent.act('Tap Save marker');
  await session.save('acted');
});`,
    'tests/marker.setup.e2e.ts': `import { test } from 'e2e';
test.setup('saves the marker', { sessions: ['marker'] }, async ({ screen, session }) => {
  await screen.navigate('/storage');
  await screen.getByRole('button', { name: 'Save marker' }).tap();
  await session.save('marker');
});`,
    'tests/password.setup.e2e.ts': `import { test, credentials } from 'e2e';
test.setup('fills the password', { sessions: ['signed-in'] }, async ({ screen, session }) => {
  await screen.navigate('/');
  await screen.getByLabel('Password').fill(credentials.user('ada').password);
  await session.save('signed-in');
});`,
    'tests/other.e2e.ts': `import { test } from 'e2e';
test('never runs under explore', async () => {
  throw new Error('an ordinary test ran');
});`,
  };
  let app: FixtureApp;
  let project: FixtureProject;

  beforeAll(async () => {
    app = await startFixtureApp();
    project = createProject(files);
  });

  afterAll(async () => {
    project?.cleanup();
    await app?.close();
  });

  const exploreWithSession = (model: ModelInstance, session: string): Promise<ExploreOutcome> =>
    explore({
      cwd: project.dir,
      rawConfig: {
        targets: [{ name: 'web', engine: web({ app: { url: app.url } }) }] as never,
        agents: { default: { model } },
        credentials: { ada: { username: 'ada@example.test', password: 'bookworm' } },
        actionTimeout: 10_000,
      },
      goal: 'Explore the storage page',
      session,
      maxSteps: 1,
      timeoutMs: 180_000,
    });

  const ran = (outcome: ExploreOutcome) =>
    outcome.report.run.results
      .filter((result) => result.status !== 'skipped')
      .map((result) => result.titlePath.at(-1))
      .toSorted((a, b) => (a ?? '').localeCompare(b ?? ''));

  it('runs only the setup that saves the session, then explores from it, signed in, with screenshots when no secret was filled', async () => {
    const planPrompts: string[] = [];
    let storageScreen = '';
    const model = installExploreModel({
      plan: (call) => {
        planPrompts.push(call.instruction);
        return planPrompts.length === 1
          ? { decision: 'step', title: 'Storage', instruction: 'Check the storage marker' }
          : { decision: 'finish', summary: 'The restored marker is shown.' };
      },
      loop: (call) => {
        if (call.turn === 1) return [{ toolName: 'navigate', input: { url: `${app.url}/storage` } }];
        if (call.turn === 2) {
          storageScreen = call.lastToolResult;
          return [{ toolName: FINDING_TOOL_NAME, input: COUNTER_FINDING }];
        }
        return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'Marker is saved' } }];
      },
    });
    const outcome = await exploreWithSession(model, 'marker');

    expect(outcome.report.run.errors).toEqual([]);
    assertValidReport(outcome.report);
    expect(ran(outcome)).toEqual(['Explore the storage page', 'saves the marker']);
    expect(outcome.report.run.results.find((result) => result.titlePath.at(-1) === 'saves the marker')!.status).toBe('passed');
    expect(storageScreen).toMatch(/"Marker"[^\n]*saved/);
    const attempt = outcome.report.run.results.find((result) => result.file === 'explore')!.attempts[0]!;
    expect(attempt.steps[0]!.api).toBe('app.open');
    expect(planPrompts[0]).toContain('The app starts signed in: the run restored the session "marker"');
    expect(planPrompts[0]).toContain('work as the signed-in user rather than signing in again');
    expect(loopCalls[0]!.system).toContain('restored the session "marker"');
    const finding = outcome.explore.findings[0]!;
    expect(finding.artifactId).toBeDefined();
    expect(attempt.artifacts.find((artifact) => artifact.id === finding.artifactId)).toMatchObject({ kind: 'screenshot' });
  }, 120_000);

  it('attaches a screenshot to findings of a session whose setup filled a secret, keeping the value out of the report', async () => {
    const model = installExploreModel({
      plan: (call) =>
        call.instruction.includes('(none yet')
          ? { decision: 'step', title: 'Home', instruction: 'Look at the home page' }
          : { decision: 'finish', summary: 'One finding with evidence.' },
      loop: (call) =>
        call.turn === 1
          ? [{ toolName: FINDING_TOOL_NAME, input: COUNTER_FINDING }]
          : [{ toolName: 'complete_step', input: { status: 'passed', summary: 'Looked' } }],
    });
    const outcome = await exploreWithSession(model, 'signed-in');

    expect(outcome.report.run.errors).toEqual([]);
    expect(ran(outcome)).toEqual(['Explore the storage page', 'fills the password']);
    expect(outcome.explore.findings).toHaveLength(1);
    expect(outcome.explore.findings[0]!.artifactId).toBeDefined();
    expect(JSON.stringify(outcome.report)).not.toContain('bookworm');
  }, 120_000);

  it('runs an agentic setup as the project agent, not the explorer: its own prompt, tools, and cache, and no findings', async () => {
    const setupCalls: LoopCall[] = [];
    const model = installExploreModel({
      plan: (call) =>
        call.instruction.includes('(none yet')
          ? { decision: 'step', title: 'Storage', instruction: 'Look at the storage page' }
          : { decision: 'finish', summary: 'Looked around the storage page.' },
      loop: (call) => {
        if (call.system.includes('Exploration mode')) {
          return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'Looked' } }];
        }
        setupCalls.push(call);
        if (setupCalls.length === 1) {
          return [
            { toolName: 'tap', input: { target: nodeIdFor(call.prompt, /button "Save marker"/) } },
            { toolName: FINDING_TOOL_NAME, input: COUNTER_FINDING },
          ];
        }
        return [{ toolName: 'complete_step', input: { status: 'passed', summary: 'Saved the marker' } }];
      },
    });
    const outcome = await exploreWithSession(model, 'acted');

    expect(outcome.report.run.errors).toEqual([]);
    expect(ran(outcome)).toEqual(['Explore the storage page', 'has the agent save the marker']);
    const setup = outcome.report.run.results.find((result) => result.titlePath.at(-1) === 'has the agent save the marker')!;
    expect(setup.status).toBe('passed');
    expect(setupCalls.length).toBeGreaterThan(0);
    for (const call of setupCalls) {
      expect(call.system).not.toContain('Exploration mode');
      expect(call.system).not.toContain('Explore the storage page');
      expect(call.prompt).not.toContain('Explore the storage page');
      expect(call.toolNames).not.toContain(FINDING_TOOL_NAME);
    }
    expect(outcome.explore.findings).toEqual([]);
    const setupAct = setup.attempts[0]!.steps.find((step) => step.api === 'agent.act')!;
    expect(setupAct.cache).toBeDefined();
    const exploreAttempt = outcome.report.run.results.find((result) => result.file === 'explore')!.attempts[0]!;
    expect(exploreAttempt.steps.filter((step) => step.api === 'agent.act').map((step) => step.cache)).toEqual([undefined]);
  }, 120_000);

  it('fails an unknown session at collection, naming the declared ones, before anything runs', async () => {
    const model = installExploreModel({
      plan: () => ({ decision: 'finish', summary: 'never asked' }),
      loop: () => [{ toolName: 'complete_step', input: { status: 'passed', summary: 'never asked' } }],
    });
    const outcome = await exploreWithSession(model, 'markr');

    expect(outcome.exitCode).toBe(2);
    expect(outcome.status).toBe('error');
    expect(outcome.report.run.results).toEqual([]);
    expect(outcome.report.run.errors).toEqual([
      expect.objectContaining({
        phase: 'collection',
        code: 'COLLECTION_ERROR',
        message: expect.stringMatching(/^test "Explore the storage page" in explore consumes session "markr" but no setup test produces it; setup tests declare "acted", "marker", "signed-in"; did you mean "marker"\?$/),
      }),
    ]);
    expect(fakeCalls).toEqual([]);
  });
});

describe('explore from e2e/runner', () => {
  let project: FixtureProject;

  beforeAll(() => {
    project = createProject({});
  });

  afterAll(() => {
    project?.cleanup();
  });

  const config = (model: ModelInstance) => ({
    targets: [counterTarget('web')],
    agents: { default: { model } },
    actionTimeout: 10_000,
  });

  const warningModel = (): ModelInstance => {
    let plans = 0;
    return installExploreModel({
      plan: () => {
        plans += 1;
        return plans === 1 ? { decision: 'step', title: 'Counter', instruction: 'Look at the counter' } : { decision: 'finish', summary: 'Only polish items.' };
      },
      loop: (call) =>
        call.turn === 1
          ? [{ toolName: FINDING_TOOL_NAME, input: { ...COUNTER_FINDING, kind: 'warning', severity: 1 } }]
          : [{ toolName: 'complete_step', input: { status: 'passed', summary: 'Looked' } }],
    });
  };

  it('explores from a runtime config, streams its progress, and returns the report and record without live handles', async () => {
    const model = installExploreModel({
      plan: (call) =>
        call.instruction.includes('(none yet')
          ? { decision: 'step', title: 'Counter', instruction: 'Look at the counter' }
          : { decision: 'finish', summary: 'One defect on the home page.' },
      loop: (call) =>
        call.turn === 1
          ? [{ toolName: FINDING_TOOL_NAME, input: COUNTER_FINDING }]
          : [{ toolName: 'complete_step', input: { status: 'passed', summary: 'Looked' } }],
    });
    const events: RunEvent[] = [];
    const outcome = await publicExplore({
      cwd: project.dir,
      config: config(model),
      goal: 'Explore the home page and find bugs',
      maxSteps: 2,
      timeoutMs: 180_000,
      onEvent: (event) => { events.push(event); },
    });

    expect(outcome.exitCode).toBe(1);
    expect(outcome.status).toBe('failed');
    expect(outcome.explore).toMatchObject({ goal: 'Explore the home page and find bugs', ended: 'finished', summary: 'One defect on the home page.' });
    expect(outcome.explore.findings.map((finding) => finding.title)).toEqual([COUNTER_FINDING.title]);
    expect(outcome.report.run.explore).toEqual(outcome.explore);
    const phases = events.flatMap((event) => (event.type === 'explore' ? [event.progress.phase] : []));
    expect(phases).toEqual(expect.arrayContaining(['started', 'step-started', 'finding', 'step-finished', 'finished']));
    expect(events.at(-1)).toMatchObject({ type: 'run-finished', exitCode: 1, status: 'failed' });
    expect(outcome.reportPath).toBe(path.join(project.dir, '.e2e', 'report.json'));
    expect(JSON.parse(readFileSync(outcome.reportPath!, 'utf8'))).toEqual(outcome.report);
    expect(outcome).not.toHaveProperty('config');
    expect(outcome).not.toHaveProperty('results');
    assertValidReport(outcome.report);
  }, 120_000);

  it('interrupts through its signal, finishes cleanup without exiting the caller, and permits the next exploration', async () => {
    const model = installExploreModel({
      plan: () => ({ decision: 'step', title: 'Counter', instruction: 'Look at the counter' }),
      loop: () => [{ toolName: 'observe', input: {} }],
    });
    const controller = new AbortController();
    const outcome = await publicExplore({
      cwd: project.dir,
      config: config(model),
      goal: 'Explore the home page and find bugs',
      maxSteps: 2,
      timeoutMs: 180_000,
      interruptSignal: controller.signal,
      onEvent: (event) => { if (event.type === 'explore' && event.progress.phase === 'step-started') controller.abort(); },
    });

    expect(outcome.exitCode).toBe(130);
    expect(outcome.status).toBe('interrupted');
    expect(outcome.explore.findings).toEqual([]);
    expect(outcome.report.run.results[0]?.attempts[0]?.cleanup).toBe('complete');
    assertValidReport(outcome.report);
    const next = await publicExplore({ cwd: project.dir, config: config(warningModel()), maxSteps: 1, timeoutMs: 180_000 });
    expect(next.exitCode).toBe(0);
    expect(next.status).toBe('passed');
  }, 120_000);

  it('rejects options out of range before anything starts, and shares the public run reservation', async () => {
    await expect(publicExplore({ cwd: project.dir, config: config(warningModel()), maxSteps: 0 })).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
    await expect(publicExplore({ cwd: project.dir, config: config(warningModel()), target: 'missing' })).rejects.toMatchObject({ code: 'UNKNOWN_TARGET' });

    let overlap: Promise<unknown> | undefined;
    const outcome = await publicExplore({
      cwd: project.dir,
      config: config(warningModel()),
      maxSteps: 1,
      timeoutMs: 180_000,
      onEvent: (event) => {
        if (event.type === 'run-started') overlap = publicRun({ cwd: project.dir, config: config(warningModel()) }).catch((cause: unknown) => cause);
      },
    });
    expect(outcome.exitCode).toBe(0);
    expect(await overlap).toMatchObject({ code: 'RUNNER_BUSY', message: 'a public run is already in progress; await it before starting another' });
  }, 120_000);

  it('delivers the notices decided before the run through onEvent, and ignores options outside its type', async () => {
    const events: RunEvent[] = [];
    const outcome = await publicExplore({
      cwd: project.dir,
      config: {
        ...config(warningModel()),
        targets: [counterTarget('web'), counterTarget('other')],
      },
      maxSteps: 1,
      timeoutMs: 180_000,
      onEvent: (event) => { events.push(event); },
      ...({ output: 'elsewhere', reporters: ['json'] } as object),
    });

    expect(outcome.exitCode).toBe(0);
    const notice = events.find((event) => event.type === 'notice' && event.target === 'run');
    expect(notice).toMatchObject({ source: { kind: 'run' }, level: 'info', message: 'exploring target "web"; pass --target to explore another' });
    expect(events.findIndex((event) => event.type === 'run-started')).toBeLessThan(events.indexOf(notice!));
    expect(outcome.reportPath).toBe(path.join(project.dir, '.e2e', 'report.json'));
    expect(outcome.report.run.results.map((result) => result.targetId)).toEqual(['web']);
  }, 120_000);

  describe('what a config file prints while it loads', () => {
    const TOKEN = 'explore-output-token-42';
    const DRIVER = `import { explore } from 'e2e/runner';
try {
  await explore({ config: 'e2e.config.ts', target: 'missing' });
} catch (error) {
  console.error(\`explore rejected: \${error.code}: \${error.message}\`);
}
`;
    const projects: FixtureProject[] = [];
    afterAll(() => { for (const fixture of projects.splice(0)) fixture.cleanup(); });

    function runDriver(configSource: string) {
      const fixture = createProject({ 'e2e.config.ts': configSource, 'driver.mjs': DRIVER });
      projects.push(fixture);
      const child = spawnSync(process.execPath, ['driver.mjs'], {
        cwd: fixture.dir,
        env: { ...process.env, CI: '', E2E_TELEMETRY_DISABLED: '1', NO_COLOR: '1' },
        encoding: 'utf8',
        timeout: 30_000,
      });
      expect(child.error).toBeUndefined();
      return child;
    }

    it.each([
      { reporter: 'list', shown: 'stdout', quiet: 'stderr' },
      { reporter: 'json', shown: 'stderr', quiet: 'stdout' },
    ] as const)('is redacted with the secrets the config declares ($reporter)', ({ reporter, shown, quiet }) => {
      const child = runDriver(`import { defineEngine } from 'e2e/engine';
const token = '${TOKEN}';
console.log(\`config console.log: \${token}\`);
export default {
  targets: [{ name: 'headless', engine: defineEngine({ name: 'noop', version: '1', platform: 'test', appIdentity: () => 'noop', start: async () => ({ launch: async () => ({ dispose: async () => {} }), dispose: async () => {} }) }) }],
  secrets: { apiToken: token },
  reporters: ['${reporter}'],
};
`);
      expect(child[shown]).toContain('config console.log: <secret:apiToken>');
      expect(child[quiet]).not.toContain('config console.log:');
      expect(child.stderr).toContain('explore rejected: UNKNOWN_TARGET');
      expect(`${child.stdout}\n${child.stderr}`).not.toContain(TOKEN);
    });

    it('is withheld when the config fails to load', () => {
      const child = runDriver(`console.log('broken config: ${TOKEN}');
throw new Error('config refuses to load');
`);
      const output = `${child.stdout}\n${child.stderr}`;
      expect(output).toContain('config refuses to load');
      expect(output).toContain('withheld');
      expect(output).not.toContain(TOKEN);
    });
  });
});
