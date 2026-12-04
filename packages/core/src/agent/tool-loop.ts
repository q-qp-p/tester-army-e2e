/**
 * The tool-loop chassis: everything an AI SDK step
 * executor needs except its tool vocabulary. The built-in agent is this
 * chassis plus the grammar toolset; a device or API executor brings different
 * tools and inherits the whole discipline unchanged:
 *
 * - the `complete_step` verdict tool and the closed blocked-code policy;
 * - hard-stop handling (budget/timeout/cancel end the loop, never the model);
 * - loop guards (repeated calls and short cycles warn, then force a verdict);
 * - the wind-down notice and forced conclusion on the final turns;
 * - model-call accounting and a step transcript for `--debug`.
 */

import { executorRedactors, redactToolResult } from './redaction.ts';
import { GRAMMAR_TOOL_NAMES } from './action-names.ts';
import { modelOutputEvidence, toolOutputSinks } from './tool-output.ts';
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
import { providerHints, type ProviderHints, type ProviderModelRef } from './model/provider-hints.ts';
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
  waitingToolNames,
  isFailedResult,
} from './loop-guards.ts';

/** Turns remaining when the loop warns the model to wrap up, by default. */
const WIND_DOWN_TURNS = 5;

/**
 * Default ceiling on the remaining step time under which the loop takes the
 * verdict it can get. A slow provider turn runs tens of seconds; concluding
 * with the model's own summary beats a verdict-less STEP_TIMEOUT every time.
 * The effective window is a quarter of the step's budget, capped here, so a
 * short step keeps most of its clock for work instead of losing half of it to
 * the wind-down.
 */
const CLOCK_WIND_DOWN_MS = 60_000;
const CLOCK_WIND_DOWN_FRACTION = 4;

/** Turns from the budget ceiling at which only the conclusion tool is offered. */
const FORCED_CONCLUSION_TURNS = 2;

/** Starts each loop note, in the report and the debug transcript alike. */
const LOOP_NOTE = '[loop] ';

/** Transcript ceiling per step; enough for every turn without unbounded logs. */
const MAX_TRANSCRIPT_CHARS = 262_144;
/** Per-turn clips: the model's prose, one tool call's arguments, one tool result. */
const MAX_TURN_TEXT_CHARS = 1_000;
const MAX_TURN_CALL_CHARS = 400;
const MAX_TURN_RESULT_CHARS = 600;
/** The report keeps the last turns of a step, each clipped again to this. */
const MAX_REPORTED_TURNS = 12;
const MAX_REPORTED_CALLS = 8;
const MAX_REPORTED_CALL_CHARS = 200;
const MAX_REPORTED_OUTCOME_CHARS = 600;
/** The loop's own notes on a reported turn, kept past the outcome clip; with it, inside the report's 2048-char field. */
const MAX_REPORTED_NOTES_CHARS = 1_000;

/** One turn as the loop keeps it: the loop's notes apart from what the model and the tools produced. */
interface LoopTurn extends StepTurn {
  /** Loop events after the turn (a resent request, a shrunk history), each prefixed with `LOOP_NOTE`. */
  notes: string[];
}

/** How the loop asks for tool calls: the SDK's forced modes, or `auto` for a model that rejects them. */
type ToolChoiceMode = 'required' | 'auto';

/**
 * Part of every step's instructions. A model that rejects a forced tool
 * choice is held to it by the prompt instead, and since the rule is there
 * from the first turn, the switch to `auto` changes nothing else in the
 * request: the system prompt is part of the prefix a provider caches and
 * binds reasoning to.
 */
const TOOL_CALLS_ONLY_RULE =
  'Reply with tool calls only. A reply without a tool call does nothing and spends a turn; the step ends only through complete_step.';

/** The usage of a turn the SDK threw on: the provider answered, but the SDK reports no usage for it. */
const UNREPORTED_USAGE = {
  inputTokens: undefined,
  inputTokenDetails: { noCacheTokens: undefined, cacheReadTokens: undefined, cacheWriteTokens: undefined },
  outputTokens: undefined,
  outputTokenDetails: { textTokens: undefined, reasoningTokens: undefined },
  totalTokens: undefined,
};

/**
 * Part of every step's instructions: how to end a step that only asks for
 * actions without spending a turn reading the last result. That turn can
 * take longer than short-lived feedback lasts, such as a toast the test
 * checks right after the step.
 */
const SAME_TURN_VERDICT_RULE =
  'A step that only lists actions to perform (type this, select that, press the button) ends in the turn of its final action: send that action and then complete_step with status "passed" in one reply. ' +
  'complete_step is not an action, so it may follow the submit or tap that ends a turn. This is the one case where you conclude before seeing the last result: write the summary from what you did, since the test checks the outcome itself, and short-lived feedback such as a toast is gone by the next turn. ' +
  'The runner takes that verdict only after the calls before it in the turn have run, and refuses it, with their results to read, when one of them failed or the last of them changed nothing. Calls after complete_step in a turn do not run. ' +
  'A step that names an outcome to reach or to see (sign in, find, confirm, check that) is not such a step: read the result and conclude on the next turn.';

/** Added to the verdict tool's description, so the model meets the same-turn verdict where it picks the tool too. */
const SAME_TURN_VERDICT_HINT =
  ' On a step that only lists actions, send it in the same turn as the final action, after it; the runner checks those actions before it takes the verdict.';

/** One tool call of a turn as the model sent it, in the order it sent them. */
interface SentCall {
  readonly toolCallId: string;
  readonly toolName: string;
}

/** Sent when a turn came back as text without a tool call. */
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
      // The AI SDK is an optional peer; load it before anything touches it —
      // including the context's model getter below.
      const ai = await loadAiSdk();
      // The context's model getter resolves the configured model on read, so
      // an executor that brought its own never touches (or fails on) it.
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

/** One step's loop state and wiring; constructed fresh per runStep. */
class LoopRun {
  private readonly conclusion;
  private hardStop: AgentError | undefined;
  private guardStop: string | undefined;
  private noticedGuardReason: string | undefined;
  /** The waits already warned in this step, by key: other notices in between do not make a wait warned again. */
  private readonly noticedWaits = new Set<string>();
  /** Whether each look (by call id) showed a change, read when the result was new and kept past compaction. */
  private readonly looks = new Map<string, boolean>();
  private noticedLowClock = false;
  /** A turn asked again (a refused forced choice, an overflow) resends the request that already carries the notice. */
  private noticedWindDown = false;
  /** Every turn that ran, oldest first: the debug transcript is rendered from it, the report keeps the tail. */
  private readonly turns: LoopTurn[] = [];
  /** Loop notes from before the first turn. */
  private readonly preamble: string[] = [];
  /** Model turns that ran; `turns` mirrors it. */
  private turnsUsed = 0;
  private readonly maxTurns: number;
  /** Remaining step time under which the loop forces a verdict. */
  private readonly clockWindDownMs: number;
  /** Request hints for the model's provider; a no-op for providers without any. */
  private readonly hints: ProviderHints;
  /** The history the last request went out with, for shrinking after an overflow. */
  private lastRequest: ModelMessage[] | undefined;
  /** A digest of what each message of the last request held, for telling a rewritten message from a carried one. */
  private lastShape: string[] | undefined;
  /** Turns spent by earlier generate calls of this step; nonzero only after an overflow retry. */
  private turnOffset = 0;
  /**
   * Set once an overflow was handled: the retry note when the history was
   * shrunk and resent, or why it was not. A second overflow is the step's
   * verdict, and the note completes its message.
   */
  private overflowNote: string | undefined;
  /** How this step asks for tool calls; flips to `auto` when the model rejects a forced choice. */
  private toolChoice: ToolChoiceMode;
  /** The last turn that ran, for continuing after a reply without tool calls. */
  private lastStep: StepResult<ToolSet> | undefined;
  /** Whether the turn's response carried a forced-choice downgrade, which `wrapGenerate` took out of the warnings the SDK logs. */
  private downgraded = false;
  /** `model` as the loop sends requests to it: each one bounded, so a stalled response is sent again. */
  private readonly requestModel: SdkLanguageModel;
  /** The tool calls of the current turn's reply, in the order the model sent them; empty before the reply. */
  private sentCalls: readonly SentCall[] = [];
  /**
   * The calls of the current turn that ran, by call id, each settling to why
   * a verdict sent after it in the turn is refused (undefined when nothing
   * is wrong). A call the SDK refused before dispatch never gets here.
   */
  private readonly ranCalls = new Map<string, Promise<string | undefined>>();
  /** The executor's own tools, before the loop wraps them: the loop guard reads their handlers' marks. */
  private executorTools: ToolSet = {};

  constructor(
    private readonly ai: AiSdk,
    private readonly options: ToolLoopExecutorOptions,
    private readonly context: StepExecutorContext,
    private readonly model: SdkLanguageModel,
  ) {
    this.conclusion = createVerdictTool(context.step.kind);
    this.toolChoice = prefersAutoToolChoice(model, options.providerOptions ?? context.providerOptions)
      ? 'auto'
      : 'required';
    this.requestModel = ai.wrapLanguageModel({
      model: withStallGuard(ai, withMissingCredentialNamed(ai, model), (stallMs) => {
        this.note(`turn ${String(this.turnsUsed + 1)} got no response in ${String(stallMs / 1000)}s: sending it again`);
      }),
      middleware: {
        // The turn's tool calls in the model's order, read before the SDK
        // dispatches any of them, so the verdict knows what came before it.
        wrapGenerate: async ({ doGenerate }) => {
          const result = await doGenerate();
          this.sentCalls = result.content.flatMap((part) =>
            part.type === 'tool-call' && part.providerExecuted !== true ? [{ toolCallId: part.toolCallId, toolName: part.toolName }] : []);
          // The SDK logs exactly the warnings returned here, so a downgrade the
          // loop handles is taken out before it prints; every other warning,
          // and every call a custom tool makes, reaches the logger as before.
          if (!result.warnings.some(isForcedToolChoiceDowngraded)) return result;
          this.downgraded = true;
          return { ...result, warnings: result.warnings.filter((warning) => !isForcedToolChoiceDowngraded(warning)) };
        },
        transformParams: async ({ params }) => ({
          ...params,
          prompt: params.prompt.map(message => message.role === 'assistant' ? redactAssistantText(message, executorRedactors.get(context)) : message.role !== 'tool' ? message : {
            ...message,
            content: message.content.map(part => {
              if (part.type !== 'tool-result') return part;
              const output = part.output;
              // Run JSON serialization before redaction: dictionaries, class
              // instances and toJSON hooks must expose the text a provider sees.
              const serialized = output.type === 'json' || output.type === 'error-json'
                // oxlint-disable-next-line e2e/no-unchecked-json -- round-trips this process's own JSON.stringify of an SDK JSON payload to honor toJSON before redacting
                ? { ...output, value: JSON.parse(JSON.stringify(output.value)) as typeof output.value }
                : output;
              return { ...part, output: redactToolResult(context, serialized) };
            }),
          }),
        }),
      },
    });
    this.hints = providerHints(model as ProviderModelRef);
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
      this.model as { provider?: string; modelId?: string },
    );
    let prompt = await this.options.buildPrompt(this.context);
    for (;;) {
      // Built per attempt: the instructions and the tool-choice mode can
      // change between a refused request and its retry.
      const loop = this.buildLoop(tools);
      try {
        const result = await loop.generate({
          prompt,
          abortSignal: this.context.signal,
          // The whole loop, retries included, ends with the step's clock; the
          // judgment adapter bounds its calls the same way.
          timeout: Math.max(1, this.context.budgets.remainingMs()),
          onStepStart: tracker.onStepStart,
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

  /**
   * The executor's tools, each recording its call as part of the current
   * turn, so a `complete_step` later in the turn can wait for it. A call the
   * model sent after a `complete_step` in the same turn does not run at all:
   * its place in the reply decides that, not how the concurrent calls
   * happen to interleave.
   */
  private inTurnOrder(tools: ToolSet): ToolSet {
    const recorded: Record<string, ToolSet[string]> = {};
    for (const [name, tool] of Object.entries(tools)) {
      if (tool.execute === undefined) {
        recorded[name] = tool;
        continue;
      }
      const convert = tool.toModelOutput;
      recorded[name] = {
        ...tool,
        // The model reads the converted output, which can spell a value the result does not.
        ...(convert === undefined || GRAMMAR_TOOL_NAMES.has(name)
          ? {}
          : {
              toModelOutput: (options: Parameters<typeof convert>[0]) => {
                const output: unknown = convert(options);
                const note = (settled: unknown): void => this.noteToolOutput(modelOutputEvidence(settled));
                if (isPromiseLike(output)) void Promise.resolve(output).then(note, () => undefined);
                else note(output);
                return output;
              },
            }),
        execute: (input: never, options: ToolExecutionOptions<unknown>) => {
          if (this.callsBefore(options.toolCallId).some((call) => call.toolName === 'complete_step')) {
            return Promise.resolve(`${name} did not run: complete_step came before it in this turn, and nothing after a verdict runs.`);
          }
          let result: unknown;
          try {
            // Read per call: a handler replaced after the tools were built is the one that runs.
            result = tool.execute!(input, options);
          } catch (error) {
            this.ranCalls.set(options.toolCallId, Promise.resolve('failed'));
            if (!GRAMMAR_TOOL_NAMES.has(name)) this.noteToolFailure(error);
            throw error;
          }
          // A grammar tool answers with the screen, which the step already keeps; any other tool's result is its own evidence.
          const note = GRAMMAR_TOOL_NAMES.has(name) ? undefined : toolOutputSinks.get(this.context);
          if (note !== undefined) this.noteToolOutput(result);
          const tracked = trackOutcome(name, result, note);
          this.ranCalls.set(options.toolCallId, tracked.problem);
          return tracked.result;
        },
      } as ToolSet[string];
    }
    return recorded;
  }

  /** Hands what a tool returned to the step's tool evidence, so the trace cache never replays a value typed from it. */
  private noteToolOutput(result: unknown): void {
    const sink = toolOutputSinks.get(this.context);
    if (sink === undefined || isAsyncIterable(result)) return;
    if (isPromiseLike(result)) void Promise.resolve(result).then(sink, (error: unknown) => this.noteToolFailure(error));
    else sink(result);
  }

  /** The model is told why a tool failed, so the message is read like a result. */
  private noteToolFailure(error: unknown): void {
    toolOutputSinks.get(this.context)?.(error instanceof Error ? error.message : error);
  }

  /** The calls the model sent before `toolCallId` in the current turn's reply; none when the id is not in it. */
  private callsBefore(toolCallId: string): readonly SentCall[] {
    const index = this.sentCalls.findIndex((call) => call.toolCallId === toolCallId);
    return index === -1 ? [] : this.sentCalls.slice(0, index);
  }

  /**
   * The conclusion tool, made to come last in its turn: it waits for every
   * call the model sent before it in the same turn, so an action batched with
   * the verdict runs instead of being skipped as concluding, and the step
   * ends without a turn spent reading that action's result. The verdict is
   * refused when one of those calls did not run (the SDK refused its input)
   * or failed, or when the last of them had no visible effect; the model
   * reads their results and concludes again. A hard stop during them ends the step as a hard stop,
   * never under the verdict.
   */
  private sameTurnConclusion(): Tool {
    const tool = this.conclusion.tool;
    const execute = tool.execute!.bind(tool);
    return {
      ...tool,
      description: `${tool.description ?? ''}${SAME_TURN_VERDICT_HINT}`,
      execute: async (input: never, options: ToolExecutionOptions<unknown>) => {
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
          // An earlier action can change nothing the tree lists and still
          // land, such as typing into a password field, whose value the
          // tree masks; only the final action's lack of effect refuses.
          if (problem === NO_EFFECT && index < problems.length - 1) continue;
          return `Rejected: ${name} ${problem} in this turn, so the verdict sent with it was not taken. ` +
            'Read its result above, then act again or call complete_step.';
        }
        return execute(input, options);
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
        // Counted across every generate call of the step, so a retry after an
        // overflow continues the same turn budget rather than starting a new one.
        ({ steps }) => this.turnOffset + steps.length >= this.maxTurns,
      ],
      prepareStep: ({ messages, stepNumber, steps }) =>
        this.prepareTurn(messages, this.turnOffset + stepNumber, steps.at(-1)),
    });
  }

  /**
   * A generate call that returned without a verdict and without a hard stop
   * ended on a turn that made no tool call: the SDK loop stops when there is
   * nothing to execute. Under `required` the SDK throws instead (see
   * `freeToolChoiceRetry`); under `auto` the model may answer in prose. While turns remain, the reply is kept in the
   * history and the model is told to act, on the same turn budget.
   */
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

  /**
   * A turn forced to call `complete_step` that called other tools instead:
   * the SDK throws `ToolChoiceViolationError` before running any of them. It
   * is handled like a call to a tool the turn does not offer: the turn counts,
   * each call goes back to the model as an error result, and the model is
   * asked again on the same turn budget. Out of turns, the step ends as
   * `STEP_NO_CONCLUSION`, like any step that never concluded.
   */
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

  /**
   * Counts a turn the provider answered, and billed, before the SDK threw on
   * it. The SDK reports no usage for such a turn.
   */
  private recordThrownTurn(tracker: ModelCallTracker, calls: string[], outcome: string): void {
    tracker.onStepEnd({ usage: UNREPORTED_USAGE, providerMetadata: undefined, reasoningText: undefined });
    this.turnsUsed += 1;
    this.turns.push({ index: this.turnsUsed, calls, outcome, notes: [] });
    this.attachTranscript();
  }

  /**
   * A model that refuses a forced tool choice (HTTP 400 naming
   * `tool_choice`) is asked again with `auto`, on the same turn budget; the
   * instructions already hold the tool-calls-only rule, so nothing else in
   * the request changes. So is one whose reply had no
   * tool call under a forced choice: the SDK throws `ToolChoiceViolationError`
   * for it, which happens when the provider downgraded the choice to `auto`
   * and the model answered in prose. Either way the refusal is remembered:
   * for the whole model when its message names the model, else for these
   * `providerOptions`, so later steps that match start in that mode.
   */
  private freeToolChoiceRetry(cause: unknown, tracker: ModelCallTracker): ModelMessage[] | undefined {
    if (this.toolChoice === 'auto' || this.lastRequest === undefined) return undefined;
    if (this.context.signal.aborted || this.hardStop !== undefined) return undefined;
    let refusal: ForcedToolChoiceRefusal;
    if (isForcedToolCallSkipped(cause)) {
      this.recordThrownTurn(tracker, [], skippedReplyText(cause.content));
      this.note(`turn ${String(this.turnsUsed)} answered without the forced tool call: retrying with auto`);
      refusal = 'options';
    } else {
      const rejected = forcedToolChoiceRefusal(cause);
      if (rejected === undefined) return undefined;
      this.note(`the model rejected a forced tool choice before turn ${String(this.turnsUsed + 1)}: retrying with auto`);
      refusal = rejected;
    }
    this.toolChoice = 'auto';
    rememberAutoToolChoice(this.model, this.options.providerOptions ?? this.context.providerOptions, refusal);
    this.turnOffset = this.turnsUsed;
    return this.lastRequest;
  }

  /**
   * A provider that downgraded a forced choice to `auto` on its own (a
   * `toolChoice` warning on a turn that otherwise succeeded) is treated like
   * one that refused it: the rest of the step asks with `auto` under the
   * tool-calls-only rule. The downgrade is remembered for these
   * `providerOptions`, since the warning does not say whether the model or
   * the options caused it, so later steps with the same options start in
   * that mode.
   */
  private noticeToolChoiceDowngrade(): void {
    const downgraded = this.downgraded;
    this.downgraded = false;
    if (!downgraded || this.toolChoice === 'auto') return;
    this.toolChoice = 'auto';
    rememberAutoToolChoice(this.model, this.options.providerOptions ?? this.context.providerOptions, 'options');
    this.note(`the provider sent auto in place of a forced tool choice on turn ${String(this.turnsUsed)}: continuing with auto`);
  }

  /**
   * The one recovery the loop attempts on its own: a request the provider
   * refused as too large is sent again with the history shrunk — superseded
   * screens elided, long texts cut — on the same turn budget. Anything else,
   * a second overflow included, is left to the caller's error translation.
   */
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
    // Nothing to elide and nothing to clip: the system prompt, the tool
    // definitions, or the sheer number of messages is what does not fit, and
    // sending the same request again would only spend another call on it.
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
          return redactToolResult(this.context, await body());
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

  /**
   * Per-turn policy, in order: the executor's history preparation, the loop guards,
   * inject the wind-down notice, and — near the budget or after a guard stop —
   * offer only the conclusion tool. Two forced turns, not one, so a rejected
   * verdict (blocked without a code) can be repaired.
   */
  private async prepareTurn(
    messages: ModelMessage[],
    stepNumber: number,
    previous: StepResult<ToolSet> | undefined,
  ): Promise<{
    messages?: ModelMessage[];
    activeTools?: string[];
    toolChoice?: ToolChoiceMode | { type: 'tool'; toolName: string };
  }> {
    // Every call of the previous turn has finished by now: the SDK runs a
    // turn's calls before it prepares the next.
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
    // A message rewritten since the last request (a superseded screen or
    // screenshot elided, a history shrunk) edits the prefix a provider may
    // have bound the reasoning after it to: where it does, that reasoning is
    // not sent again, and the step's transcript says so.
    const rewritten = this.firstRewritten(prepared);
    if (rewritten !== undefined) {
      const rebound = this.hints.afterEdit(prepared, rewritten);
      if (rebound !== prepared) {
        this.note(`before turn ${String(stepNumber + 1)}: message ${String(rewritten + 1)} was rewritten, so the reasoning after it is not sent again`);
        prepared = rebound;
      }
    }
    const turnsLeft = this.maxTurns - stepNumber;
    // Never on the very first turn: a deliberately short step timeout still
    // deserves one working turn before the clock takes the verdict.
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
      // Read per turn: a handler replaced after the tools were built (in
      // buildPrompt, say) may write, and loses the waiting room.
      const waiting = waitingToolNames(this.executorTools);
      // The calls are the ones the model reads, after an executor's own
      // prepareMessages; each look's result is read while it is the newest,
      // before compaction can elide its lead line, and kept for the turns after.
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
        // Repeated looks at a save or load still in progress are a wait the
        // rules ask for, so the notice bounds the wait instead of calling it a circle.
        prepared = appendNotice(
          prepared,
          guard.waiting === true
            ? `[SYSTEM NOTICE] ${guard.reason}. Observe again only while the screen still shows the work in progress; ` +
                'once it is done, do what the step still asks for, then call complete_step with your verdict.'
            : `[SYSTEM NOTICE] You appear to be going in circles: ${guard.reason}. ` +
                'Change approach, or call complete_step with your best verdict.',
        );
      }
    }
    // A streak of failures with varied inputs is the same circle by another
    // route: the approach is not working, whatever id it tries next.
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
    // The cache breakpoint rides on the newest message, whatever the turn
    // added; the history the SDK carries forward keeps it there until the
    // next turn moves it again.
    const outgoing = this.hints.markLatest(prepared);
    this.lastRequest = outgoing;
    this.lastShape = outgoing.map(shapeOf);
    // A model that rejects forced choices is offered the conclusion tool
    // alone under `auto`; the notices above already tell it to call it.
    return {
      ...(outgoing === messages ? {} : { messages: outgoing }),
      ...(forced
        ? {
            activeTools: ['complete_step'],
            toolChoice:
              this.toolChoice === 'required' ? { type: 'tool' as const, toolName: 'complete_step' } : 'auto',
          }
        : { toolChoice: this.toolChoice }),
    };
  }

  /**
   * The index of the first message whose content is not what the last
   * request sent at that position, if any: a message the executor's
   * `prepareMessages` or the overflow shrink rewrote. The comparison is by
   * value, against what was kept from the last request rather than its
   * message objects: an executor that edits a message in place leaves the
   * object in both histories, and one that clones the history changes no
   * message at all.
   */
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
      // Written by the config or an executor, so core never redacted it: the step's own redactor, which knows this test's secrets and the keys of the moment, not values earlier tests learned.
      parts.push((executorRedactors.get(this.context) ?? redactProviderKeys)(system));
    }
    const project = this.context.agentContext;
    if (project !== undefined && project.trim() !== '') {
      parts.push(`Project context:\n${project}`);
    }
    parts.push(`${VERDICT_RULES}\n- ${SAME_TURN_VERDICT_RULE}\n- ${TOOL_CALLS_ONLY_RULE}`);
    return parts.join('\n\n');
  }

  /**
   * Records one turn: what the model said and called, and what came back,
   * each clipped. A call the SDK refused before dispatch (a tool the step
   * does not offer, an input outside its closed schema) never ran and has no
   * result; the turn shows its error instead, rendered as the model read it.
   */
  private recordTurn(step: StepResult<ToolSet>): void {
    this.turnsUsed += 1;
    const text = step.text.trim();
    this.turns.push({
      index: this.turnsUsed,
      calls: step.toolCalls.map((call) => `${call.toolName}(${truncate(safeJson(call.input), MAX_TURN_CALL_CHARS)})`),
      outcome: [
        ...(text === '' ? [] : [`assistant: ${truncate(text, MAX_TURN_TEXT_CHARS)}`]),
        ...step.content.flatMap((part) => {
          if (part.type === 'tool-result') return [`[${part.toolName}] ${truncate(describeOutput(part.output), MAX_TURN_RESULT_CHARS)}`];
          if (part.type === 'tool-error') return [`[${part.toolName}] error: ${truncate(String(part.error), MAX_TURN_RESULT_CHARS)}`];
          return [];
        }),
      ].join('\n'),
      notes: [],
    });
    // Attached as each turn ends, not only once the loop returns: a step the
    // clock ends settles without waiting for the loop, and keeps its turns.
    this.attachTranscript();
  }

  /**
   * A loop event between turns (a reply without a tool call, an overflow
   * retry) is written onto the turn it followed, so the report and the
   * transcript both show it where it happened; before the first turn it opens
   * the record.
   */
  private note(text: string): void {
    (this.turns.at(-1)?.notes ?? this.preamble).push(`${LOOP_NOTE}${text}`);
    this.attachTranscript();
  }

  /** Hands the step its turns: the tail for the report, and every turn as the debug transcript. */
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

/**
 * A turn's outcome as the report keeps it: the tool results clipped, and the
 * loop's notes after them, clipped apart, since they come last and one clip
 * would drop them.
 */
function reportedOutcome(turn: LoopTurn): string {
  const outcome = truncate(turn.outcome, MAX_REPORTED_OUTCOME_CHARS);
  if (turn.notes.length === 0) return outcome;
  return `${outcome}\n${truncate(turn.notes.join('\n'), MAX_REPORTED_NOTES_CHARS)}`;
}

/** Why a verdict is refused after an action whose screen did not change though it should have. */
const NO_EFFECT = 'had no visible effect';

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return typeof value === 'object' && value !== null && typeof (value as { then?: unknown }).then === 'function';
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return typeof value === 'object' && value !== null && Symbol.asyncIterator in value;
}

/**
 * A tool call's result as the SDK gets it, and why a verdict after it in the
 * turn is refused once it settles. The SDK takes a promise, a plain value,
 * or an async iterable whose last value is the output and whose earlier ones
 * are preliminary; the iterable is relayed value by value, so the problem
 * settles only when the SDK has read it to the end.
 */
function trackOutcome(
  name: string,
  result: unknown,
  note?: (output: unknown) => void,
): { readonly result: unknown; readonly problem: Promise<string | undefined> } {
  if (isPromiseLike(result)) {
    return { result, problem: Promise.resolve(result).then((output) => callProblem(name, output), () => 'failed') };
  }
  if (!isAsyncIterable(result)) return { result, problem: Promise.resolve(callProblem(name, result)) };
  let settle: (problem: string | undefined) => void = () => {};
  const problem = new Promise<string | undefined>((resolve) => {
    settle = resolve;
  });
  return { result: relayOutputs(name, result, settle, note), problem };
}

/**
 * Yields every value of a tool's async iterable, settling the call's problem
 * from the last one, or as failed when it throws. `note` gets what the
 * model reads of it: the last value, or the failure's message.
 */
async function* relayOutputs(
  name: string,
  source: AsyncIterable<unknown>,
  settle: (problem: string | undefined) => void,
  note?: (output: unknown) => void,
): AsyncGenerator<unknown> {
  let last: unknown;
  try {
    for await (const value of source) {
      last = value;
      yield value;
    }
    note?.(last);
    settle(callProblem(name, last));
  } catch (error) {
    note?.(error instanceof Error ? error.message : error);
    settle('failed');
    throw error;
  } finally {
    // Read only part of the way: the output the model gets is unknown.
    settle('did not finish');
  }
}

/**
 * Why a verdict sent after this call in the same turn is refused, read off
 * the result the model would read: `failed` for a failure the loop guards
 * count as one, `had no visible effect` for an action whose screen did not
 * change though it should have. A structured result is a project tool's own
 * shape and says nothing either way.
 */
function callProblem(name: string, output: unknown): string | undefined {
  const text = typeof output === 'string' ? output : isScreenOutput(output) ? output.text : undefined;
  if (text === undefined) return undefined;
  if (isFailedResult(name, text)) return 'failed';
  if (reportsNoEffect(text)) return NO_EFFECT;
  return undefined;
}

function appendNotice(messages: ModelMessage[], content: string): ModelMessage[] {
  return [...messages, { role: 'user', content }];
}

/** Longest text a message part keeps after an overflow; the head of a screen still names its controls. */
const OVERFLOW_TEXT_CLIP_CHARS = 16_384;

/**
 * Shrinks a history the provider refused as too large: every superseded full
 * screen is elided regardless of the cache-friendly budget, then any text
 * still longer than the clip, the text beside a screenshot included, is cut
 * to its head with a notice, so the model knows to observe again for what it
 * no longer sees.
 */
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

/** Characters of text a history carries, for the transcript's account of a shrink. */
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

/**
 * An assistant message with what the model wrote redacted, before it is sent
 * back as history: a model that repeats a secret or a provider key it was
 * shown, in an error or on a screen, must not be handed it again as text.
 * Its tool calls stay as it made them, and so does its reasoning, which a
 * provider signs and refuses once a character of it has changed.
 */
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
  // Redacted before the cut: half a value is no longer a match. What the step reports is redacted again, whole.
  const safe = processSecrets.redact(text);
  return safe.length <= max ? safe : `${safe.slice(0, max)}…[truncated]`;
}

/** A tool result for the transcript: a screenshot-carrying result reads as its text plus the image size, never the bytes. */
/** The prose of a reply the SDK refused for lacking the forced tool call, as a turn outcome. */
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

/** One part of a provider reply as the SDK hands it on a `ToolChoiceViolationError`. */
interface RawReplyPart {
  readonly type?: unknown;
  readonly text?: unknown;
  readonly toolCallId?: unknown;
  readonly toolName?: unknown;
  readonly input?: unknown;
  readonly providerMetadata?: ToolCallPart['providerOptions'];
}

/**
 * A reply the SDK threw on, as the assistant message the SDK's own history
 * would carry: its text, reasoning, and tool calls, each with the provider's
 * metadata (reasoning signatures and Gemini's thought signatures ride there),
 * and the tool calls apart, to answer each with a result.
 */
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

/** A raw tool call's input for the history: the parsed JSON, or the text itself when it does not parse. */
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
