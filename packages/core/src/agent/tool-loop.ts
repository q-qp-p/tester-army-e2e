import { executorRedactors, redactToolResult } from './redaction.ts';
import { redactStepText } from './provider-keys.ts';
import { RECORDED_BY_HARNESS } from './action-names.ts';
import { toolGaps } from './step-execution.ts';
import { processSecrets, redactProviderKeys } from '../run/secrecy.ts';
import type { StepTurn } from '../run/steps.ts';
import type { AssistantModelMessage, ModelMessage, StepResult, Tool, ToolCallPart, ToolExecutionOptions, ToolSet } from 'ai';
import { asSdkLanguageModel, loadAiSdk, type AiSdk, type SdkLanguageModel } from './ai-sdk.ts';
import { MODEL_REQUEST_HEADERS } from '../internal/client-identity.ts';
import { ConfigurationError, providerFailureMessage, withHint } from '../internal/errors.ts';
import type { ProviderOptions } from '../types.ts';
import { failureHint, isAbort, isModelRefusal, modelRefusalError, TRANSPORT_RETRIES, unservedModelError } from './model/sdk.ts';
import { isContextOverflow } from './model/overflow.ts';
import {
  forcedToolChoiceRefusal,
  isForcedToolCallMismatched,
  isForcedToolCallSkipped,
  isForcedToolChoiceDowngraded,
  prefersAutoToolChoice,
  rememberAutoToolChoice,
  type ForcedToolChoiceRefusal,
} from './model/tool-choice.ts';
import { missingCredentialError, withMissingCredentialNamed } from './model/missing-credential.ts';
import { withStallGuard } from './model/stall.ts';
import { providerHints, type ProviderHints } from './model/provider-hints.ts';
import { isScreenOutput, reportsNoEffect, toolResultTexts } from './screen-update.ts';
import { shapeOf } from './message-shape.ts';
import { compactScreenHistory } from './transcript-compaction.ts';
import { AgentError, isAgentError } from './error.ts';
import {
  RUNTIME_CODES,
  type StepExecutor,
  type StepExecutorContext,
  type StepVerdict,
} from './executor.ts';
import { createVerdictTool, trackModelCalls, VERDICT_RULES, type ModelCallTracker } from './primitives.ts';
import {
  checkFailureStreak,
  checkLoopGuards,
  DEFAULT_LOOP_GUARD_THRESHOLDS,
  extractGuardCalls,
  extractToolResults,
  type GuardSeenResult,
  type LoopGuardVerdict,
  waitingToolNames,
  isFailedResult,
} from './loop-guards.ts';

const WIND_DOWN_TURNS = 5;

const CLOCK_WIND_DOWN_MS = 60_000;
const CLOCK_WIND_DOWN_FRACTION = 4;

const FORCED_CONCLUSION_TURNS = 2;

const LOOP_NOTE = '[loop] ';

const MAX_TRANSCRIPT_CHARS = 262_144;
const MAX_TURN_TEXT_CHARS = 1_000;
const MAX_TURN_CALL_CHARS = 400;
const MAX_TURN_RESULT_CHARS = 600;
const MAX_REPORTED_TURNS = 12;
const MAX_REPORTED_CALLS = 8;
const MAX_REPORTED_CALL_CHARS = 200;
const MAX_REPORTED_OUTCOME_CHARS = 600;
const MAX_REPORTED_NOTES_CHARS = 1_000;

interface LoopTurn extends StepTurn {
  notes: string[];
}

type ToolChoiceMode = 'required' | 'auto';

const TOOL_CALLS_ONLY_RULE =
  'Reply with tool calls only. A reply without a tool call does nothing and spends a turn; the step ends only through complete_step.';

const UNREPORTED_USAGE = {
  inputTokens: undefined,
  inputTokenDetails: { noCacheTokens: undefined, cacheReadTokens: undefined, cacheWriteTokens: undefined },
  outputTokens: undefined,
  outputTokenDetails: { textTokens: undefined, reasoningTokens: undefined },
  totalTokens: undefined,
};

const SAME_TURN_VERDICT_RULE =
  'A step that only lists actions to perform (type this, select that, press the button) ends in the turn of its final action: send that action and then complete_step with status "passed" in one reply. ' +
  'complete_step is not an action, so it may follow the submit or tap that ends a turn. This is the one case where you conclude before seeing the last result: write the summary from what you did, since the test checks the outcome itself, and short-lived feedback such as a toast is gone by the next turn. ' +
  'The runner takes that verdict only after the calls before it in the turn have run, and refuses it, with their results to read, when one of them failed or the last of them changed nothing. Calls after complete_step in a turn do not run. ' +
  'A step that names an outcome to reach or to see (sign in, find, confirm, check that) is not such a step: read the result and conclude on the next turn.';

const RECORDING_RULE =
  'Read the result of the last action before calling complete_step, even for an action-only step. Return verify based on that result. A verdict sent alongside an action cannot be recorded.';

const SAME_TURN_VERDICT_HINT =
  ' On a step that only lists actions, send it in the same turn as the final action, after it; the runner checks those actions before it takes the verdict.';

interface SentCall {
  readonly toolCallId: string;
  readonly toolName: string;
}

const TEXT_REPLY_NOTICE =
  '[SYSTEM] Your last reply had no tool call, so nothing happened. Continue with a tool call, or call complete_step with your verdict.';

/** Loop services the executor's tool bodies run under. */
export interface ToolLoopHelpers {
  /**
   * Runs one tool body under loop policy: nothing executes once the step is
   * concluding, a runtime hard stop ends the loop, and every other failure
   * goes back to the model as text it can react to, named by `label`.
   */
  guard<Value>(body: () => Promise<Value>, label?: string): Promise<Value | string>;
  /** True once a verdict or hard stop landed; late tool calls should no-op. */
  concluding(): boolean;
  /** Records a runtime hard stop (budget/timeout/cancel) that ends the loop. */
  reportHardStop(error: AgentError): void;
}

export interface ToolLoopExecutorOptions {
  readonly name: string;
  readonly version?: string;
  /**
   * Fail a context overflow as `ASSERTION_INCONCLUSIVE` instead of shrinking
   * the history and retrying: for an assertion loop whose earlier screens are
   * evidence it must not drop.
   */
  readonly inconclusiveOnOverflow?: boolean;
  /** AI SDK language model; defaults to the config-resolved `agent.model`. */
  readonly model?: SdkLanguageModel;
  /**
   * Executor-specific system guidance (what the tools are, how to address
   * targets), fixed or built per step from its context. The chassis appends
   * the project context and the verdict rules.
   */
  readonly system?: string | ((context: StepExecutorContext) => string);
  /** Builds the step's tool vocabulary; `complete_step` is added by the chassis. */
  readonly tools: (context: StepExecutorContext, helpers: ToolLoopHelpers) => ToolSet;
  /**
   * Builds the step's opening prompt: one user message, or a whole message
   * history ending in the step's request.
   */
  readonly buildPrompt: (context: StepExecutorContext) => string | ModelMessage[] | Promise<string | ModelMessage[]>;
  /**
   * AI SDK provider options sent with every model call (thinking level,
   * effort). Defaults to the config-resolved `agent.providerOptions`.
   */
  readonly providerOptions?: ProviderOptions;
  /**
   * Between-turn history preparation: compaction, and anything the executor
   * wants the model to read before its next turn. Runs before the loop's own
   * notices; the returned history carries forward to later turns.
   */
  readonly prepareMessages?: (
    messages: ModelMessage[],
    turn: PreparedTurn,
  ) => Promise<PreparedMessages> | PreparedMessages;
}

/**
 * What `prepareMessages` hands back: the history for the next turn, and
 * optionally a reason to stop — the executor has evidence the loop guards
 * cannot see that the step is not progressing. A stop forces the conclusion
 * tool exactly like a loop guard.
 */
export type PreparedMessages = ModelMessage[] | { readonly messages: ModelMessage[]; readonly stop?: string };

/** What an executor's `prepareMessages` learns about the turn that just ended. */
export interface PreparedTurn {
  /** Zero-based index of the turn about to run. */
  readonly stepNumber: number;
  /** Tool names the previous turn called, in order; empty on the first turn. */
  readonly previousToolCalls: readonly string[];
}

/**
 * Builds a step executor from a tool vocabulary and the shared loop chassis.
 * Its model turns per step are the agent's `maxModelCalls`.
 */
export function createToolLoopExecutor(options: ToolLoopExecutorOptions): StepExecutor {
  if ('maxTurns' in options) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      'createToolLoopExecutor({ maxTurns }) was removed: set maxModelCalls on the agents entry that runs the executor',
    );
  }
  return {
    name: options.name,
    ...(options.version === undefined ? {} : { version: options.version }),
    ...(options.model === undefined ? {} : { model: options.model }),
    async runStep(context: StepExecutorContext): Promise<StepVerdict> {
      const ai = await loadAiSdk();
      const model: SdkLanguageModel | undefined =
        options.model ??
        (context.model === undefined ? undefined : asSdkLanguageModel(context.model));
      if (model === undefined) {
        throw new AgentError(
          'MODEL_UNAVAILABLE',
          `the "${options.name}" executor requires a model: set model on its agents entry, or pass one to createToolLoopExecutor({ model })`,
        );
      }
      const loop = new LoopRun(ai, options, context, model);
      return loop.run();
    },
  };
}

class LoopRun {
  private readonly conclusion;
  private hardStop: AgentError | undefined;
  private guardStop: string | undefined;
  private noticedGuardReason: string | undefined;
  private readonly noticedWaits = new Set<string>();
  private readonly looks = new Map<string, GuardSeenResult>();
  private noticedLowClock = false;
  private noticedWindDown = false;
  private offeredTools: 'full' | 'verify' | 'forced' = 'full';
  private readonly turns: LoopTurn[] = [];
  private readonly preamble: string[] = [];
  private turnsUsed = 0;
  private readonly maxTurns: number;
  private readonly clockWindDownMs: number;
  private readonly hints: ProviderHints;
  private lastRequest: ModelMessage[] | undefined;
  private lastShape: string[] | undefined;
  private turnOffset = 0;
  private overflowNote: string | undefined;
  private toolChoice: ToolChoiceMode;
  private lastStep: StepResult<ToolSet> | undefined;
  private downgraded = false;
  private readonly requestModel: SdkLanguageModel;
  private sentCalls: readonly SentCall[] = [];
  private readonly ranCalls = new Map<string, Promise<string | undefined>>();
  private repeated = { call: '', times: 0 };
  private executorTools: ToolSet = {};
  private readonly recordsChecks: boolean;

  constructor(
    private readonly ai: AiSdk,
    private readonly options: ToolLoopExecutorOptions,
    private readonly context: StepExecutorContext,
    private readonly model: SdkLanguageModel,
  ) {
    this.recordsChecks = context.recordChecks !== undefined && context.step.kind === 'act';
    this.conclusion = createVerdictTool(context.step.kind, { checks: context.recordChecks ?? false });
    this.toolChoice = prefersAutoToolChoice(model, options.providerOptions ?? context.providerOptions)
      ? 'auto'
      : 'required';
    this.requestModel = ai.wrapLanguageModel({
      model: withStallGuard(ai, withMissingCredentialNamed(ai, model), (stallMs) => {
        this.note(`turn ${String(this.turnsUsed + 1)} got no response in ${String(stallMs / 1000)}s: sending it again`);
      }),
      middleware: {
        wrapGenerate: async ({ doGenerate }) => {
          const result = await doGenerate();
          this.sentCalls = result.content.flatMap((part) =>
            part.type === 'tool-call' && part.providerExecuted !== true ? [{ toolCallId: part.toolCallId, toolName: part.toolName }] : []);
          if (!result.warnings.some(isForcedToolChoiceDowngraded)) return result;
          this.downgraded = true;
          return { ...result, warnings: result.warnings.filter((warning) => !isForcedToolChoiceDowngraded(warning)) };
        },
        transformParams: async ({ params }) => ({
          ...params,
          ...(params.tools === undefined ? {} : { tools: params.tools.map((tool) => (tool.type === 'function' && tool.description !== undefined ? { ...tool, description: redactStepText(context, tool.description) } : tool)) }),
          prompt: params.prompt.map((message) => {
            if (message.role === 'assistant') return redactAssistantText(message, executorRedactors.get(context));
            if (message.role !== 'tool') return message;
            return {
              ...message,
              content: message.content.map(part => {
                if (part.type !== 'tool-result') return part;
                const output = part.output;
                const serialized = output.type === 'json' || output.type === 'error-json'
                  // oxlint-disable-next-line e2e/no-unchecked-json -- round-trips this process's own JSON.stringify of an SDK JSON payload to honor toJSON before redacting
                  ? { ...output, value: JSON.parse(JSON.stringify(output.value)) as typeof output.value }
                  : output;
                return { ...part, output: redactToolResult(context, serialized) };
              }),
            };
          }),
        }),
      },
    });
    this.hints = providerHints(model);
    this.maxTurns = context.budgets.maxModelCalls;
    this.clockWindDownMs = Math.min(
      CLOCK_WIND_DOWN_MS,
      Math.floor(context.budgets.remainingMs() / CLOCK_WIND_DOWN_FRACTION),
    );
  }

  async run(): Promise<StepVerdict> {
    const helpers = this.helpers();
    this.executorTools = this.options.tools(this.context, helpers);
    const tools: ToolSet = {
      ...this.inTurnOrder(this.executorTools),
      complete_step: this.sameTurnConclusion(),
    };
    const tracker = trackModelCalls(
      this.context,
      this.model,
    );
    let prompt = await this.options.buildPrompt(this.context);
    for (;;) {
      const loop = this.buildLoop(tools);
      try {
        const result = await loop.generate({
          prompt,
          abortSignal: this.context.signal,
          timeout: Math.max(1, this.context.budgets.remainingMs()),
          onStepStart: () => tracker.onStepStart(),
          onStepEnd: (step) => {
            this.lastStep = step;
            this.recordTurn(step);
            tracker.onStepEnd(step);
            this.noticeToolChoiceDowngrade();
          },
        });
        if (result.finishReason === 'content-filter' && !this.conclusion.concluded()) {
          throw modelRefusalError({ provider: this.model.provider, id: this.model.modelId }, result.rawFinishReason);
        }
        const continued = this.continueAfterTextReply(result.responseMessages);
        if (continued !== undefined) {
          prompt = continued;
          continue;
        }
        break;
      } catch (cause) {
        if (isModelRefusal(cause)) {
          this.attachTranscript();
          throw modelRefusalError({ provider: this.model.provider, id: this.model.modelId }, undefined, cause);
        }
        const shrunk = this.overflowRetry(cause);
        if (shrunk !== undefined) {
          prompt = shrunk;
          continue;
        }
        const corrected = this.correctForcedTurn(cause, tracker);
        if (corrected === 'out-of-turns') break;
        if (corrected !== undefined) {
          prompt = corrected;
          continue;
        }
        const freed = this.freeToolChoiceRetry(cause, tracker);
        if (freed === 'out-of-turns') break;
        if (freed !== undefined) {
          prompt = freed;
          continue;
        }
        this.attachTranscript();
        if (this.context.signal.aborted) {
          throw new AgentError('CANCELLED', 'the step was cancelled', { cause });
        }
        if (this.hardStop !== undefined) throw this.hardStop;
        if (isAgentError(cause)) throw cause;
        if (isAbort(cause)) {
          throw new AgentError('STEP_TIMEOUT', 'model call exceeded the remaining step timeout', { cause });
        }
        const message = providerFailureMessage(cause);
        if (isContextOverflow(cause)) {
          throw new AgentError(
            'CONTEXT_OVERFLOW',
            `the model request exceeded the context window${this.overflowNote ?? ''}: ${message}`,
            { cause },
          );
        }
        const named = unservedModelError(cause) ?? missingCredentialError(cause);
        if (named !== undefined) throw named;
        throw new AgentError(
          'MODEL_PROVIDER_FAILED',
          withHint(`the model provider failed: ${message}`, failureHint(cause)),
          { cause },
        );
      }
    }
    this.attachTranscript();
    const verdict = this.conclusion.verdict();
    if (verdict !== undefined) return verdict;
    if (this.hardStop !== undefined) {
      if (this.hardStop.code === 'CANCELLED') throw this.hardStop;
      return { status: 'blocked', summary: this.hardStop.message, errorCode: this.hardStop.code };
    }
    return {
      status: 'failed',
      summary: `the agent used ${this.turnsUsed} of ${this.maxTurns} turn(s) without calling complete_step`,
      errorCode: 'STEP_NO_CONCLUSION',
    };
  }

  private inTurnOrder(tools: ToolSet): ToolSet {
    const recorded: Record<string, ToolSet[string]> = {};
    const waiting = waitingToolNames(tools);
    const limit = DEFAULT_LOOP_GUARD_THRESHOLDS.variedStop;
    for (const [name, tool] of Object.entries(tools)) {
      if (tool.execute === undefined) {
        recorded[name] = tool;
        continue;
      }
      recorded[name] = {
        ...tool,
        execute: (input: never, options: ToolExecutionOptions<unknown>) => {
          if (this.callsBefore(options.toolCallId).some((call) => call.toolName === 'complete_step')) {
            throw new Error(`${name} did not run: complete_step came before it in this turn, and nothing after a verdict runs.`);
          }
          const call = `${name} ${JSON.stringify(input)}`;
          this.repeated = { call, times: call === this.repeated.call ? this.repeated.times + 1 : 1 };
          if (this.repeated.times > limit && !waiting.has(name)) {
            throw new Error(`${name} did not run: the same call already ran ${String(limit)} times in a row. Call complete_step with your best verdict.`);
          }
          if ((tool as { readonly [RECORDED_BY_HARNESS]?: unknown })[RECORDED_BY_HARNESS] !== tool.execute) toolGaps.get(this.context.budgets)?.(name);
          let result: unknown;
          try {
            result = tool.execute!(input, options);
          } catch (error) {
            this.ranCalls.set(options.toolCallId, Promise.resolve('failed'));
            throw error;
          }
          const tracked = trackOutcome(name, result);
          this.ranCalls.set(options.toolCallId, tracked.problem);
          return tracked.result;
        },
      } as ToolSet[string];
    }
    return recorded;
  }

  private callsBefore(toolCallId: string): readonly SentCall[] {
    const index = this.sentCalls.findIndex((call) => call.toolCallId === toolCallId);
    return index === -1 ? [] : this.sentCalls.slice(0, index);
  }

  private sameTurnConclusion(): Tool {
    const tool = this.conclusion.tool;
    const execute = tool.execute!.bind(tool);
    return {
      ...tool,
      description: (tool.description ?? '') + (this.recordsChecks ? '' : SAME_TURN_VERDICT_HINT),
      execute: async (input: never, options: ToolExecutionOptions<unknown>): Promise<unknown> => {
        const earlier = this.callsBefore(options.toolCallId).filter((call) => call.toolName !== 'complete_step');
        if (earlier.length === 0 || this.conclusion.concluded()) return execute(input, options);
        const problems = await Promise.all(earlier.map(async (call) => {
          const ran = this.ranCalls.get(call.toolCallId);
          return { name: call.toolName, problem: ran === undefined ? 'did not run' : await ran };
        }));
        if (this.hardStop !== undefined || this.context.signal.aborted) {
          return 'The step is already concluding; no further actions run.';
        }
        for (const [index, { name, problem }] of problems.entries()) {
          if (problem === undefined) continue;
          if (problem === NO_EFFECT && index < problems.length - 1) continue;
          return `Rejected: ${name} ${problem} in this turn, so the verdict sent with it was not taken. ` +
            'Read its result above, then act again or call complete_step.';
        }
        return execute(withoutVerify(input), options);
      },
    } as Tool;
  }

  private buildLoop(tools: ToolSet) {
    const system = this.instructions();
    const providerOptions = this.hints.providerOptions(
      this.options.providerOptions ?? this.context.providerOptions,
      system,
    );
    return new this.ai.ToolLoopAgent({
      model: this.requestModel,
      instructions: this.hints.instructions(system),
      tools,
      toolChoice: this.toolChoice,
      ...(providerOptions === undefined ? {} : { providerOptions: providerOptions as never }),
      maxRetries: TRANSPORT_RETRIES,
      headers: MODEL_REQUEST_HEADERS,
      stopWhen: [
        () => this.conclusion.concluded() || this.hardStop !== undefined,
        ({ steps }) => this.turnOffset + steps.length >= this.maxTurns,
      ],
      prepareStep: ({ messages, stepNumber, steps }) =>
        this.prepareTurn(messages, this.turnOffset + stepNumber, steps.at(-1)),
    });
  }

  private continueAfterTextReply(responseMessages: readonly ModelMessage[]): ModelMessage[] | undefined {
    if (this.conclusion.concluded() || this.hardStop !== undefined || this.context.signal.aborted) return undefined;
    if (this.turnsUsed >= this.maxTurns || this.lastRequest === undefined) return undefined;
    if (this.lastStep === undefined || this.lastStep.toolCalls.length > 0) return undefined;
    this.turnOffset = this.turnsUsed;
    this.note(`turn ${String(this.turnsUsed)} made no tool call: asking for one`);
    const reply = responseMessages.at(-1);
    return [
      ...this.lastRequest,
      ...(reply !== undefined && reply.role === 'assistant' ? [reply] : []),
      { role: 'user', content: TEXT_REPLY_NOTICE },
    ];
  }

  private correctForcedTurn(cause: unknown, tracker: ModelCallTracker): ModelMessage[] | 'out-of-turns' | undefined {
    if (this.lastRequest === undefined || this.context.signal.aborted || this.hardStop !== undefined) return undefined;
    if (!isForcedToolCallMismatched(cause)) return undefined;
    const reply = thrownReply(cause.content);
    const results = reply.calls.map((call) => ({
      type: 'tool-result' as const,
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      output: {
        type: 'error-text' as const,
        value: `${call.toolName} did not run: only complete_step is available now. Call complete_step with your verdict.`,
      },
    }));
    this.recordThrownTurn(
      tracker,
      reply.calls.map((call) => `${call.toolName}(${truncate(safeJson(call.input), MAX_TURN_CALL_CHARS)})`),
      [
        skippedReplyText(cause.content),
        ...results.map((result) => `[${result.toolName}] error: ${result.output.value}`),
      ].filter((line) => line !== '').join('\n'),
    );
    if (this.turnsUsed >= this.maxTurns) return 'out-of-turns';
    this.note(`turn ${String(this.turnsUsed)} called other tools in place of complete_step: asking again`);
    this.turnOffset = this.turnsUsed;
    return [...this.lastRequest, reply.message, { role: 'tool', content: results }];
  }

  private recordThrownTurn(tracker: ModelCallTracker, calls: string[], outcome: string): void {
    tracker.onStepEnd({ usage: UNREPORTED_USAGE, providerMetadata: undefined, reasoningText: undefined });
    this.turnsUsed += 1;
    this.turns.push({ index: this.turnsUsed, calls, outcome, notes: [] });
    this.attachTranscript();
  }

  private freeToolChoiceRetry(cause: unknown, tracker: ModelCallTracker): ModelMessage[] | 'out-of-turns' | undefined {
    if (this.toolChoice === 'auto' || this.lastRequest === undefined) return undefined;
    if (this.context.signal.aborted || this.hardStop !== undefined) return undefined;
    let refusal: ForcedToolChoiceRefusal;
    let retry: string;
    if (isForcedToolCallSkipped(cause)) {
      this.recordThrownTurn(tracker, [], skippedReplyText(cause.content));
      retry = `turn ${String(this.turnsUsed)} answered without the forced tool call: retrying with auto`;
      refusal = 'options';
    } else {
      const rejected = forcedToolChoiceRefusal(cause);
      if (rejected === undefined) return undefined;
      retry = `the model rejected a forced tool choice before turn ${String(this.turnsUsed + 1)}: retrying with auto`;
      refusal = rejected;
    }
    this.toolChoice = 'auto';
    rememberAutoToolChoice(this.model, this.options.providerOptions ?? this.context.providerOptions, refusal);
    if (this.turnsUsed >= this.maxTurns) return 'out-of-turns';
    this.note(retry);
    this.turnOffset = this.turnsUsed;
    return this.lastRequest;
  }

  private noticeToolChoiceDowngrade(): void {
    const downgraded = this.downgraded;
    this.downgraded = false;
    if (!downgraded || this.toolChoice === 'auto') return;
    this.toolChoice = 'auto';
    rememberAutoToolChoice(this.model, this.options.providerOptions ?? this.context.providerOptions, 'options');
    this.note(`the provider sent auto in place of a forced tool choice on turn ${String(this.turnsUsed)}: continuing with auto`);
  }

  private overflowRetry(cause: unknown): ModelMessage[] | undefined {
    if (this.overflowNote !== undefined || this.lastRequest === undefined) return undefined;
    if (this.context.signal.aborted || this.hardStop !== undefined || !isContextOverflow(cause)) return undefined;
    if (this.options.inconclusiveOnOverflow === true) {
      throw new AgentError(
        'ASSERTION_INCONCLUSIVE',
        'step evidence exceeds the model context window; earlier viewports cannot be discarded',
      );
    }
    const before = textChars(this.lastRequest);
    const shrunk = shrinkForOverflow(this.lastRequest);
    const after = textChars(shrunk);
    if (after >= before) {
      this.overflowNote = ' and the step history had nothing left to shrink';
      this.note(`context overflow before turn ${String(this.turnsUsed + 1)}: nothing to shrink`);
      return undefined;
    }
    this.overflowNote = ' again after the history was shrunk once';
    this.turnOffset = this.turnsUsed;
    this.note(`context overflow before turn ${String(this.turnsUsed + 1)}: history shrunk from ${String(before)} to ${String(after)} chars, retrying once`);
    return shrunk;
  }

  private helpers(): ToolLoopHelpers {
    return {
      concluding: () => this.conclusion.concluded() || this.hardStop !== undefined,
      reportHardStop: (error) => {
        this.hardStop ??= error;
      },
      guard: async (body, label = 'Action') => {
        if (this.conclusion.concluded() || this.hardStop !== undefined) {
          return 'The step is already concluding; no further actions run.';
        }
        try {
          return redactToolResult(this.context, await body(), { numbers: false });
        } catch (cause) {
          if (isAgentError(cause) && RUNTIME_CODES.has(cause.code)) {
            this.hardStop ??= cause;
            return redactToolResult(this.context, `HARD STOP (${cause.code}): ${cause.message}`);
          }
          const message = cause instanceof Error ? cause.message : String(cause);
          return redactToolResult(this.context, `${label} failed: ${message}`);
        }
      },
    };
  }

  private async prepareTurn(
    messages: ModelMessage[],
    stepNumber: number,
    previous: StepResult<ToolSet> | undefined,
  ): Promise<{
    messages?: ModelMessage[];
    activeTools?: string[];
    toolChoice?: ToolChoiceMode | { type: 'tool'; toolName: string };
  }> {
    this.sentCalls = [];
    this.ranCalls.clear();
    let prepared = messages;
    if (this.options.prepareMessages !== undefined) {
      const result = await this.options.prepareMessages(messages, {
        stepNumber,
        previousToolCalls: previous?.toolCalls.map((call) => call.toolName) ?? [],
      });
      if (Array.isArray(result)) {
        prepared = result;
      } else {
        prepared = result.messages;
        if (result.stop !== undefined && this.guardStop === undefined) this.guardStop = result.stop;
      }
    }
    const rewritten = this.firstRewritten(prepared);
    if (rewritten !== undefined) {
      const rebound = this.hints.afterEdit(prepared, rewritten);
      if (rebound !== prepared) {
        this.note(`before turn ${String(stepNumber + 1)}: message ${String(rewritten + 1)} was rewritten, so the reasoning after it is not sent again`);
        prepared = rebound;
      }
    }
    const turnsLeft = this.maxTurns - stepNumber;
    const lowClock = stepNumber > 0 && this.context.budgets.remainingMs() < this.clockWindDownMs;
    if (lowClock && this.noticedLowClock !== true) {
      this.noticedLowClock = true;
      this.note(`before turn ${String(stepNumber + 1)}: the step is nearly out of time, asking for a verdict`);
      prepared = appendNotice(
        prepared,
        '[SYSTEM] The step is nearly out of time. Call complete_step now with your best ' +
          'verdict: passed only if you verified the goal, failed if the application ' +
          'misbehaved, blocked (with errorCode) if something outside the application ' +
          'stopped you.',
      );
    }

    if (this.guardStop === undefined) {
      const waiting = waitingToolNames(this.executorTools);
      const calls = extractGuardCalls(prepared, 'complete_step', waiting, this.looks, messages);
      const guard = checkLoopGuards(calls, DEFAULT_LOOP_GUARD_THRESHOLDS, waiting);
      const fresh =
        guard.kind === 'warn' &&
        (guard.key === undefined ? guard.reason !== this.noticedGuardReason : !this.noticedWaits.has(guard.key));
      if (guard.kind === 'stop') {
        this.guardStop = guard.reason;
      } else if (guard.kind === 'warn' && fresh) {
        if (guard.key === undefined) this.noticedGuardReason = guard.reason;
        else this.noticedWaits.add(guard.key);
        this.note(`loop guard warned before turn ${String(stepNumber + 1)}: ${guard.reason}`);
        prepared = appendNotice(prepared, guardNotice(guard));
      }
    }
    if (this.guardStop === undefined) {
      const streak = checkFailureStreak(
        extractToolResults(prepared, 'complete_step'),
        DEFAULT_LOOP_GUARD_THRESHOLDS,
      );
      if (streak.kind === 'stop') {
        this.guardStop = streak.reason;
      } else if (streak.kind === 'warn' && streak.reason !== this.noticedGuardReason) {
        this.noticedGuardReason = streak.reason;
        this.note(`loop guard warned before turn ${String(stepNumber + 1)}: ${streak.reason}`);
        prepared = appendNotice(
          prepared,
          `[SYSTEM NOTICE] ${streak.reason}. Read the failure text and the current screen and change approach; ` +
            'if the step cannot be done, call complete_step with your best verdict.',
        );
      }
    }
    if (this.guardStop !== undefined && this.guardStop !== this.noticedGuardReason) {
      this.noticedGuardReason = this.guardStop;
      this.note(`the step was stopped before turn ${String(stepNumber + 1)}: ${this.guardStop}`);
      prepared = appendNotice(
        prepared,
        `[SYSTEM] Loop guard: ${this.guardStop}. Repeating it further will not make progress. ` +
          'Call complete_step now with your best verdict: failed if the application misbehaved, ' +
          'blocked (with errorCode) if something outside the application stopped you.',
      );
    }
    if (turnsLeft === WIND_DOWN_TURNS && this.guardStop === undefined && !this.noticedWindDown) {
      this.noticedWindDown = true;
      this.note(`before turn ${String(stepNumber + 1)}: only ${String(turnsLeft)} turns remain, asking to wrap up`);
      prepared = appendNotice(
        prepared,
        `[SYSTEM NOTICE] Only ${turnsLeft} turns remain for this step. ` +
          'Finish the remaining work now, or call complete_step with your best verdict: ' +
          'failed if the application misbehaved, blocked (with errorCode) if something ' +
          'outside the application stopped you.',
      );
    }

    const forced = turnsLeft <= FORCED_CONCLUSION_TURNS || this.guardStop !== undefined || lowClock;
    const normalTools = this.context.verifyOnly && this.recordsChecks ? 'verify' : 'full';
    const offered = forced ? 'forced' : normalTools;
    if (offered !== this.offeredTools) {
      const withoutReasoning = this.hints.afterEdit(prepared, 0);
      if (withoutReasoning !== prepared) {
        const change = forced ? 'only complete_step is offered' : 'the tool list changed';
        this.note(`before turn ${String(stepNumber + 1)}: ${change}, so the earlier reasoning is not sent again`);
        prepared = withoutReasoning;
      }
      this.offeredTools = offered;
    }
    const outgoing = this.hints.markLatest(prepared);
    this.lastRequest = outgoing;
    this.lastShape = outgoing.map(shapeOf);
    return {
      ...(outgoing === messages ? {} : { messages: outgoing }),
      ...(forced
        ? {
            activeTools: ['complete_step'],
            toolChoice:
              this.toolChoice === 'required' ? { type: 'tool' as const, toolName: 'complete_step' } : 'auto',
          }
        : {
            toolChoice: this.toolChoice,
            ...(offered === 'verify'
              ? { activeTools: ['complete_step', ...Object.keys(this.executorTools).filter((name) => name === 'observe' || name === 'screenshot')] }
              : {}),
          }),
    };
  }

  private firstRewritten(messages: readonly ModelMessage[]): number | undefined {
    const last = this.lastShape;
    if (last === undefined) return undefined;
    const index = messages.findIndex((message, position) => position < last.length && shapeOf(message) !== last[position]);
    return index === -1 ? undefined : index;
  }

  private instructions(): string {
    const parts: string[] = [];
    const system =
      typeof this.options.system === 'function' ? this.options.system(this.context) : this.options.system;
    if (system !== undefined && system.trim() !== '') {
      parts.push((executorRedactors.get(this.context) ?? redactProviderKeys)(system));
    }
    const project = this.context.agentContext;
    if (project !== undefined && project.trim() !== '') {
      parts.push(`Project context:\n${project}`);
    }
    parts.push(`${VERDICT_RULES}\n- ${this.recordsChecks ? RECORDING_RULE : SAME_TURN_VERDICT_RULE}\n- ${TOOL_CALLS_ONLY_RULE}`);
    return parts.join('\n\n');
  }

  private recordTurn(step: StepResult<ToolSet>): void {
    this.turnsUsed += 1;
    const redact = (value: string): string => redactStepText(this.context, value);
    const text = step.text.trim();
    this.turns.push({
      index: this.turnsUsed,
      calls: step.toolCalls.map((call) => `${call.toolName}(${truncate(redact(safeJson(call.input)), MAX_TURN_CALL_CHARS)})`),
      outcome: [
        ...(text === '' ? [] : [`assistant: ${truncate(redact(text), MAX_TURN_TEXT_CHARS)}`]),
        ...step.content.flatMap((part) => {
          if (part.type === 'tool-result') return [`[${part.toolName}] ${truncate(redact(describeOutput(part.output)), MAX_TURN_RESULT_CHARS)}`];
          if (part.type === 'tool-error') return [`[${part.toolName}] error: ${truncate(redact(String(part.error)), MAX_TURN_RESULT_CHARS)}`];
          return [];
        }),
      ].join('\n'),
      notes: [],
    });
    this.attachTranscript();
  }

  private note(text: string): void {
    (this.turns.at(-1)?.notes ?? this.preamble).push(`${LOOP_NOTE}${text}`);
    this.attachTranscript();
  }

  private attachTranscript(): void {
    if (this.turns.length === 0 && this.preamble.length === 0) return;
    this.context.attachTurns(
      this.turns.slice(-MAX_REPORTED_TURNS).map((turn) => ({
        index: turn.index,
        calls: turn.calls.slice(0, MAX_REPORTED_CALLS).map((call) => truncate(call, MAX_REPORTED_CALL_CHARS)),
        outcome: reportedOutcome(turn),
      })),
    );
    const transcript = [
      ...this.preamble,
      ...this.turns.map((turn) => [`--- turn ${turn.index} ---`, ...turn.calls.map((call) => `tool call: ${call}`), turn.outcome, ...turn.notes].join('\n')),
    ];
    this.context.attachTranscript(truncate(transcript.join('\n'), MAX_TRANSCRIPT_CHARS));
  }
}

function reportedOutcome(turn: LoopTurn): string {
  const outcome = truncate(turn.outcome, MAX_REPORTED_OUTCOME_CHARS);
  if (turn.notes.length === 0) return outcome;
  return `${outcome}\n${truncate(turn.notes.join('\n'), MAX_REPORTED_NOTES_CHARS)}`;
}

const NO_EFFECT = 'had no visible effect';

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return typeof value === 'object' && value !== null && typeof (value as { then?: unknown }).then === 'function';
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return typeof value === 'object' && value !== null && Symbol.asyncIterator in value;
}

function trackOutcome(
  name: string,
  result: unknown,
): { readonly result: unknown; readonly problem: Promise<string | undefined> } {
  if (isPromiseLike(result)) {
    return { result, problem: Promise.resolve(result).then((output) => callProblem(name, output), () => 'failed') };
  }
  if (!isAsyncIterable(result)) return { result, problem: Promise.resolve(callProblem(name, result)) };
  let settle: (problem: string | undefined) => void = () => {};
  const problem = new Promise<string | undefined>((resolve) => {
    settle = resolve;
  });
  return { result: relayOutputs(name, result, settle), problem };
}

async function* relayOutputs(
  name: string,
  source: AsyncIterable<unknown>,
  settle: (problem: string | undefined) => void,
): AsyncGenerator {
  let last: unknown;
  try {
    for await (const value of source) {
      last = value;
      yield value;
    }
    settle(callProblem(name, last));
  } catch (error) {
    settle('failed');
    throw error;
  } finally {
    settle('did not finish');
  }
}

function withoutVerify(input: never): never {
  if (typeof input !== 'object' || input === null || !('verify' in input)) return input;
  const { verify: _verify, ...rest } = input as Record<string, unknown>;
  return rest as never;
}

function callProblem(name: string, output: unknown): string | undefined {
  const text = isScreenOutput(output) ? output.text : output;
  if (typeof text !== 'string') return undefined;
  if (isFailedResult(name, text)) return 'failed';
  if (reportsNoEffect(text)) return NO_EFFECT;
  return undefined;
}

function appendNotice(messages: ModelMessage[], content: string): ModelMessage[] {
  return [...messages, { role: 'user', content }];
}

function guardNotice(guard: Exclude<LoopGuardVerdict, { kind: 'clear' }>): string {
  if (guard.waiting === true) {
    return `[SYSTEM NOTICE] ${guard.reason}. Observe again only while the screen still shows the work in progress; ` +
      'once it is done, do what the step still asks for, then call complete_step with your verdict.';
  }
  if (guard.varied === true) {
    return `[SYSTEM NOTICE] ${guard.reason}. Carry on only if the step asks for this repetition and each call did its part; ` +
      'otherwise change approach, or call complete_step with your best verdict.';
  }
  return `[SYSTEM NOTICE] You appear to be going in circles: ${guard.reason}. Change approach, or call complete_step with your best verdict.`;
}

const OVERFLOW_TEXT_CLIP_CHARS = 16_384;

function shrinkForOverflow(messages: ModelMessage[]): ModelMessage[] {
  return compactScreenHistory(messages, { keepStaleBytes: 0 }).map((message) => {
    if (message.role === 'user') {
      if (typeof message.content === 'string') return { ...message, content: clip(message.content) };
      return {
        ...message,
        content: message.content.map((part) => (part.type === 'text' ? { ...part, text: clip(part.text) } : part)),
      };
    }
    if (message.role !== 'tool') return message;
    return {
      ...message,
      content: message.content.map((part) => {
        if (part.type !== 'tool-result') return part;
        const { output } = part;
        if (output.type === 'text') return { ...part, output: { ...output, value: clip(output.value) } };
        if (output.type !== 'content') return part;
        return {
          ...part,
          output: { ...output, value: output.value.map((item) => (item.type === 'text' ? { ...item, text: clip(item.text) } : item)) },
        };
      }),
    };
  });
}

function clip(text: string): string {
  if (text.length <= OVERFLOW_TEXT_CLIP_CHARS) return text;
  const cut = text.length - OVERFLOW_TEXT_CLIP_CHARS;
  return `${text.slice(0, OVERFLOW_TEXT_CLIP_CHARS)}\n[${String(cut)} more characters cut: the request exceeded the model's context window; observe again for what is missing]`;
}

function textChars(messages: readonly ModelMessage[]): number {
  let total = 0;
  for (const message of messages) {
    if (typeof message.content === 'string') {
      total += message.content.length;
      continue;
    }
    for (const part of message.content) {
      if (part.type === 'text') total += part.text.length;
      else if (part.type === 'tool-result') total += toolResultTexts(part.output).reduce((sum, text) => sum + text.length, 0);
    }
  }
  return total;
}

function redactAssistantText<Message extends { content: unknown }>(message: Message, redact: ((text: string) => string) | undefined): Message {
  if (redact === undefined) return message;
  if (typeof message.content === 'string') return { ...message, content: redact(message.content) };
  if (!Array.isArray(message.content)) return message;
  return {
    ...message,
    content: message.content.map((part: unknown) => {
      const record = part as { type?: unknown; text?: unknown };
      return record.type === 'text' && typeof record.text === 'string' ? { ...record, text: redact(record.text) } : part;
    }),
  };
}

function truncate(text: string, max: number): string {
  const safe = processSecrets.redact(text);
  return safe.length <= max ? safe : `${safe.slice(0, max)}…[truncated]`;
}

function skippedReplyText(content: readonly unknown[] | undefined): string {
  const text = (content ?? [])
    .flatMap((part) => {
      const record = part as { type?: unknown; text?: unknown };
      return record.type === 'text' && typeof record.text === 'string' ? [record.text] : [];
    })
    .join('')
    .trim();
  return text === '' ? '' : `assistant: ${truncate(text, MAX_TURN_TEXT_CHARS)}`;
}

interface RawReplyPart {
  readonly type?: unknown;
  readonly text?: unknown;
  readonly toolCallId?: unknown;
  readonly toolName?: unknown;
  readonly input?: unknown;
  readonly providerMetadata?: ToolCallPart['providerOptions'];
}

function thrownReply(content: readonly unknown[]): { message: AssistantModelMessage; calls: ToolCallPart[] } {
  const parts: Exclude<AssistantModelMessage['content'], string> = [];
  const calls: ToolCallPart[] = [];
  for (const part of content as readonly RawReplyPart[]) {
    const metadata = part.providerMetadata === undefined ? {} : { providerOptions: part.providerMetadata };
    if (part.type === 'text' && typeof part.text === 'string' && part.text !== '') {
      parts.push({ type: 'text', text: part.text, ...metadata });
    } else if (part.type === 'reasoning' && typeof part.text === 'string') {
      parts.push({ type: 'reasoning', text: part.text, ...metadata });
    } else if (part.type === 'tool-call' && typeof part.toolCallId === 'string' && typeof part.toolName === 'string') {
      const call: ToolCallPart = {
        type: 'tool-call',
        toolCallId: part.toolCallId,
        toolName: part.toolName,
        input: typeof part.input === 'string' ? parseToolInput(part.input) : part.input,
        ...metadata,
      };
      parts.push(call);
      calls.push(call);
    }
  }
  return { message: { role: 'assistant', content: parts }, calls };
}

function parseToolInput(input: string): unknown {
  try {
    return JSON.parse(input) as unknown;
  } catch {
    return input;
  }
}

function describeOutput(output: unknown): string {
  if (isScreenOutput(output)) return `${output.text}\n[screenshot, ${String(output.pixels.data.byteLength)} bytes]`;
  return safeJson(output);
}

function safeJson(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}
