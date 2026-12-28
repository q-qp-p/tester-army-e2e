import { AgentError, isAgentError } from '@e2e-dev/core/lib/agent/error';
import { BLOCKABLE_CODES } from '@e2e-dev/core/lib/agent/executor';
import { credentials } from '@e2e-dev/core/lib/secrets';
import type { ReportExplore, ReportExploreStep } from '../report/build.ts';
import type { Agent, AgentErrorCode, AgentParams, App } from '@e2e-dev/core/lib/types';
import type { TestFn } from '../types/test.ts';
import { openInitialApp } from '@e2e-dev/core/lib/run/app';
import { planNext, type PlanAccount, type PlanDecision } from './plan.ts';
import type { ExploreState } from './state.ts';

export const CONSECUTIVE_FAILURE_LIMIT = 3;
const FINISH_RESERVE_MS = 60_000;
const MIN_STEP_MS = 45_000;
const PLAN_TIMEOUT_MS = 90_000;
const MIN_PLAN_TIMEOUT_MS = 30_000;
const PLANNER_SHORTCOMINGS: ReadonlySet<AgentErrorCode> = new Set(['MODEL_OUTPUT_INVALID', 'ASSERTION_INCONCLUSIVE']);

export interface ExploreBodyOptions {
  readonly state: ExploreState;
  readonly stepTimeoutMs: number;
  readonly openApp?: ((app: App) => boolean) | undefined;
  readonly session?: string | undefined;
  readonly accounts?: readonly PlanAccount[] | undefined;
  readonly change?: { readonly skippable: boolean } | undefined;
  readonly now?: (() => number) | undefined;
}

interface Ending {
  readonly ended: ReportExplore['ended'];
  readonly summary?: string | undefined;
}

interface Loop {
  readonly agent: Agent;
  readonly state: ExploreState;
  readonly accounts: readonly PlanAccount[];
  readonly session: string | undefined;
  readonly change: { readonly skippable: boolean } | undefined;
  readonly secrets: AgentParams | undefined;
  readonly stepTimeoutMs: number;
  readonly remaining: () => number;
}

export function createExploreBody(options: ExploreBodyOptions): TestFn {
  const { state } = options;
  const now = options.now ?? Date.now;
  const accounts = options.accounts ?? [];
  return async ({ agent, app }) => {
    const deadline = now() + state.budgets.timeoutMs;
    state.start();
    if (options.openApp === undefined) await openInitialApp(app);
    else if (options.openApp(app)) await app.open();
    const secrets =
      accounts.length === 0
        ? undefined
        : Object.fromEntries(
            accounts.map((account) => [account.name, { username: account.username, password: credentials.user(account.name).password }]),
          );
    try {
      const ending = await runSteps({ agent, state, accounts, session: options.session, change: options.change, secrets, stepTimeoutMs: options.stepTimeoutMs, remaining: () => deadline - now() });
      state.end(ending.ended, ending.summary);
      conclude(state);
    } finally {
      state.close();
    }
  };
}

async function runSteps(loop: Loop): Promise<Ending> {
  const { agent, state, remaining } = loop;
  let plannerFailures = 0;
  for (;;) {
    const stop = mustFinish(state, remaining());
    if (stop !== undefined && remaining() < MIN_PLAN_TIMEOUT_MS) return { ended: stop.ended };
    let plan: PlanDecision;
    state.planning(stop !== undefined);
    try {
      plan = await planNext(agent, state, {
        mustFinish: stop !== undefined,
        reason: stop?.reason,
        accounts: loop.accounts,
        session: loop.session,
        change: loop.change === undefined ? undefined : { skippable: loop.change.skippable && state.steps.length === 0 && stop === undefined },
        remainingMs: remaining(),
        timeoutMs: Math.max(MIN_PLAN_TIMEOUT_MS, Math.min(PLAN_TIMEOUT_MS, remaining())),
      });
      plannerFailures = 0;
    } catch (cause) {
      if (!isAgentError(cause) || !PLANNER_SHORTCOMINGS.has(cause.code)) throw cause;
      if (stop !== undefined) return { ended: stop.ended };
      plannerFailures += 1;
      if (plannerFailures > 1) return { ended: 'aborted' };
      plan = state.steps.length === 0 ? SURVEY_STEP : CONTINUE_STEP;
    }
    if (plan.kind === 'finish') return { ended: stop?.ended ?? 'finished', summary: plan.summary };
    if (plan.kind === 'skip') return { ended: 'skipped', summary: plan.summary };
    if (stop !== undefined) return { ended: stop.ended };

    const room = remaining() - FINISH_RESERVE_MS;
    if (room < MIN_STEP_MS) return { ended: 'time' };
    const step = state.beginStep(plan.title, plan.instruction);
    const params = stepParams(state, loop.secrets);
    try {
      const result = await agent.act(step.charter, {
        timeout: Math.min(loop.stepTimeoutMs, room),
        ...(params === undefined ? {} : { params }),
      });
      state.endStep('passed', result.summary);
    } catch (cause) {
      if (!isAgentError(cause)) throw cause;
      state.endStep(stepStatus(cause), cause.explanation, cause.code);
      if (cause.code === 'CANCELLED') throw cause;
    }
  }
}

function mustFinish(
  state: ExploreState,
  remainingMs: number,
): { readonly ended: ReportExplore['ended']; readonly reason: string } | undefined {
  if (state.steps.length >= state.budgets.maxSteps) {
    return { ended: 'step-limit', reason: `the step limit of ${state.budgets.maxSteps} is reached` };
  }
  const streak = state.consecutiveFailures();
  if (streak >= CONSECUTIVE_FAILURE_LIMIT) {
    return { ended: 'stuck', reason: `${streak} steps failed in a row without a finding; exploration is stuck` };
  }
  if (remainingMs < FINISH_RESERVE_MS + MIN_STEP_MS) {
    return { ended: 'time', reason: 'the time budget is nearly spent' };
  }
  return undefined;
}

function stepParams(state: ExploreState, secrets: AgentParams | undefined): AgentParams | undefined {
  const reported = state.findings.map((finding) => finding.title);
  const params: AgentParams = {
    ...(reported.length === 0 ? {} : { reportedFindings: reported }),
    ...(secrets === undefined ? {} : { credentials: secrets }),
  };
  return Object.keys(params).length === 0 ? undefined : params;
}

function stepStatus(cause: AgentError): ReportExploreStep['status'] {
  if (cause.code === 'STEP_BUDGET_EXHAUSTED' || cause.code === 'STEP_TIMEOUT') return 'exhausted';
  return cause.code === 'CANCELLED' || cause.blocked ? 'blocked' : 'failed';
}

const SURVEY_STEP: PlanDecision = {
  kind: 'step',
  title: 'Survey the app',
  instruction:
    'Survey the app: visit each top-level page or screen the navigation offers once, note what each one is for and which controls it has, and try one obvious action on each. Report any defect you see on the way.',
};

const CONTINUE_STEP: PlanDecision = {
  kind: 'step',
  title: 'Continue exploring',
  instruction:
    'Continue the exploration: from the goal on the Test: line and the previously completed steps, pick the flow or screen the goal names that no step has covered yet, exercise it end to end with realistic inputs, and report any defect you see on the way.',
};

function conclude(state: ExploreState): void {
  if (state.ended === 'skipped') return;
  if (state.steps.length === 0 && state.findings.length === 0) {
    throw new AgentError(
      'AUTOMATION_UNSUPPORTED',
      'exploration concluded nothing: no step ran and no finding was recorded',
      { blocked: true },
    );
  }
  const issues = state.issues;
  if (issues.length > 0) {
    const titles = issues.map((finding) => `[severity ${finding.severity}] ${finding.title}`).join('; ');
    throw new AgentError('ASSERTION_FAILED', `exploration found ${issues.length} issue(s): ${titles}`);
  }
  const first = state.steps[0];
  if (first !== undefined && state.steps.every((step) => step.status === 'blocked')) {
    const code = first.errorCode as AgentErrorCode | undefined;
    throw new AgentError(
      code !== undefined && BLOCKABLE_CODES.has(code) ? code : 'AUTOMATION_UNSUPPORTED',
      `exploration could not complete a charter: ${first.summary ?? first.title}`,
      { blocked: true },
    );
  }
}
