import { redactToolResult } from './redaction.ts';
import type { StepResult, Tool, ToolSet } from 'ai';
import { z } from 'zod';
import { MAX_VERIFY_CHECKS, REPLAY_PREDICATES, readChecks } from '../cache/checks.ts';
import { fillWithKeyboardRecovery } from './fill.ts';
import { isTapActionName, type NodeActionName, type PointActionName } from '../cache/trace.ts';
import { KEY_MODIFIERS, type KeyModifier } from '../engine/contract.ts';
import type { ViewportPoint } from '../engine/surface.ts';
import { codedMessage, TestError } from '../internal/errors.ts';
import { VIEWPORT_LIMITS } from '../internal/geometry.ts';
import { isPlainObject } from '../internal/options.ts';
import type { AgentErrorCode } from '../types.ts';
import { READ_ONLY_GRAMMAR, RECORDED_BY_HARNESS } from './action-names.ts';
import { isRuntimeHardStop, BLOCKABLE_CODES, type ActionContext, type PointDragResult, type StepExecutorContext, type StepVerdict } from './executor.ts';
import { cacheTokenFields, readCost } from './model/sdk.ts';
import { markWaitingTool } from './loop-guards.ts';
import { OperationQueue } from '../internal/operation-queue.ts';
import { imagePointToViewport, POINT_VERBS } from './point-tap.ts';
import { SAMPLE_NAMES, SAMPLE_PREFIX } from './sample-files.ts';
import { ScreenPresenter, type ScreenOutput, type ScreenUpdateOptions } from './screen-update.ts';

const MODEL_ERROR_CODES = [
  'ACTION_FAILED',
  'AUTOMATION_UNSUPPORTED',
  'ASSERTION_FAILED',
  'ASSERTION_INCONCLUSIVE',
  'AUTHENTICATION_FAILED',
  'AUTH_CREDENTIAL_UNAVAILABLE',
  'AUTH_CREDENTIAL_INVALID',
  'SECRET_UNAVAILABLE',
  'ENVIRONMENT_UNAVAILABLE',
  'SEED_DATA_MISSING',
  'TEST_SETUP_FAILED',
  'APP_UNREACHABLE',
  'APP_NOT_OPEN',
  'POLICY_DENIED',
] as const satisfies readonly AgentErrorCode[];

const MAX_VERDICT_SUMMARY_CHARS = 2_000;

const MAX_SCROLL_TIMES = 20;
const MAX_SCROLL_TO_TEXT_CHARS = 200;
const MAX_PRESS_TIMES = 20;

const FOCUS_ONLY_KEYS = /^(?:(?:Shift|Control|Alt|Meta)\+)*(?:Tab|Arrow(?:Left|Right|Up|Down)|Home|End|PageUp|PageDown)$/i;

function movesFocusOnly(key: string): boolean {
  return FOCUS_ONLY_KEYS.test(key.trim());
}

const MODEL_BLOCKABLE_CODES = MODEL_ERROR_CODES.filter((code) => BLOCKABLE_CODES.has(code));

/** The verdict rules the built-in agent appends to its instructions. */
export const VERDICT_RULES = `Verdict rules:
- When the step's goal is achieved, or you are certain it cannot be, call complete_step exactly once.
- Conclude from the newest screen and changes already in this conversation; never guess success. Observe again before concluding only when the newest result shows work still in progress (a spinner, "Saving…", a pending state), or when a press that commits something (a save, a submit, a delete) showed no confirmation.
- "passed" means the application behaved as the step required. "failed" means it did not. "blocked" means credentials, the environment, or test setup prevented a product verdict — blocked says nothing about the product and requires an errorCode.`;

function schemaTool<Schema extends z.ZodObject, Output = string>(definition: {
  readonly description: string;
  readonly inputSchema: Schema;
  readonly execute: (input: z.output<Schema>) => Promise<Output>;
  readonly toModelOutput?: (options: { readonly output: Output }) => ModelOutput;
}): Tool {
  const strict = definition.inputSchema.strict();
  const inputSchema = Object.keys(definition.inputSchema.shape).length === 0
    ? z.preprocess((value) => (isPlainObject(value) ? {} : value), strict)
    : strict;
  return { ...definition, inputSchema };
}

type ModelOutput =
  | { readonly type: 'text'; readonly value: string }
  | {
      readonly type: 'content';
      readonly value: ({ readonly type: 'text'; readonly text: string } | { readonly type: 'file'; readonly data: { readonly type: 'data'; readonly data: string }; readonly mediaType: string })[];
    };

function screenTool<Schema extends z.ZodObject>(definition: {
  readonly description: string;
  readonly inputSchema: Schema;
  readonly execute: (input: z.output<Schema>) => Promise<ScreenOutput>;
}): Tool {
  return schemaTool({ ...definition, toModelOutput: screenModelOutput });
}

function screenModelOutput({ output }: { readonly output: ScreenOutput }): ModelOutput {
  if (typeof output === 'string') return { type: 'text', value: output };
  return {
    type: 'content',
    value: [
      { type: 'text', text: output.text },
      {
        type: 'file',
        data: { type: 'data', data: Buffer.from(output.pixels.data).toString('base64') },
        mediaType: output.pixels.mediaType,
      },
    ],
  };
}

/** The conclusion tool and the verdict it collected. */
export interface VerdictTool {
  /** The `complete_step` tool; add it to the toolset under that name. */
  readonly tool: Tool;
  /** The verdict once the model called the tool with an accepted one. */
  verdict(): StepVerdict | undefined;
  /** True once a verdict landed; a `stopWhen` condition for a raw loop. */
  concluded(): boolean;
}

const CHECKS_RULE =
  'This step is recorded for replay. With a passed verdict, send verify: one to six checks a replay runs on the screen to confirm it reached the same outcome. ' +
  'Write each check from a screen you have seen after the step\'s last action, never from what you expect it to show. ' +
  'Check what this step changed, on its own subject and with its exact amount (the row of the item it added, the total after the change, the box it ticked), not the page chrome or anything already true before the step. ' +
  'For a result on screen, send its current node id and the property to check, e.g. {"node":"n42","check":"exact","expected":"Order confirmed"}. The runner builds a locator. For hidden or count use a locator instead, scoped by a parent testId in withinTestId. ' +
  'Use the smallest set that proves the result. Check exact result text, including the subject and amount. A heading alone cannot prove a submission. Use contains only alongside a positive result. Never quote passwords, tokens or codes in a check or summary. Include the exact content of any new alert. Use withinTestId for count and pair any disappearance with a fresh positive result such as the deletion confirmation. ' +
  'Avoid values the app generates on each run (ids, timestamps, order numbers) unless the step is about them. ' +
  'For a changing measurement required to be greater than zero use pattern with one {positive} slot, e.g. "Download {positive} Mbps". For a new generated number use "Order #{integer}". Keep requested values, amounts, counts and existing record IDs exact. ' +
  'Leave verify out when the screen offers nothing stable and specific to check: the step is then not cached, which is safe.';

function verifySchema() {
  const field = z.string().min(1).max(240);
  const check = z.strictObject({
    node: field.optional().describe('Observation id such as n42. Use alone with check and expected, never with locator fields.'),
    testId: field.optional().describe('The node\'s testid, as the screen lists it.'),
    role: field.optional().describe('The node\'s role, as the screen lists it; include name for visible.'),
    name: field.optional().describe('With role only: the node\'s whole accessible name.'),
    text: field.optional().describe('The node\'s whole visible text, when it has no testId and no distinct role and name.'),
    withinTestId: field.optional().describe('The testId of one parent the node sits inside.'),
    check: z.enum(REPLAY_PREDICATES).describe(
      'visible or hidden: the node is shown or gone. checked or unchecked: a checkbox, switch, or radio state. exact or contains: the node\'s text equals or contains expected. pattern: the node\'s whole text equals expected, where one {positive} or {integer} stands for a number. value: an input holds expected. count: exactly expected nodes match.',
    ),
    expected: z.string().max(240).optional().describe('Only with exact, contains, pattern, value (the text) or count (a whole number such as "3").'),
  });
  return z
    .array(check)
    .min(1)
    .max(MAX_VERIFY_CHECKS)
    .optional()
    .describe(`With status passed only. ${CHECKS_RULE}`);
}

/** What `createVerdictTool` builds beyond the step's kind. */
export interface VerdictToolOptions {
  /**
   * Offers `verify` beside the verdict, for a step whose actions are recorded
   * for replay (`StepExecutorContext.recordChecks`). The verdict carries the
   * checks only when they are valid and the step passed.
   */
  readonly checks?: boolean | NonNullable<StepExecutorContext['recordChecks']>;
}

/**
 * The `complete_step` verdict tool. A blocked verdict without a blockable
 * code is rejected back to the model, a passed verdict never carries a code,
 * and the first accepted verdict is final. A code sent beside `passed` is
 * dropped and the result says so, never refused: one model attaches
 * `ACTION_FAILED` to about half of its passes, and a schema refusal had it
 * resend the identical call until the turn budget ran out.
 *
 * @param kind The step's kind. On `act`, `ASSERTION_INCONCLUSIVE` is dropped
 * from a failed verdict the same way, since only an assertion can be
 * inconclusive. Omit it to keep every code a failed verdict sends.
 * @param options `checks` adds the `verify` field; see `VerdictToolOptions`.
 */
export function createVerdictTool(kind?: 'act' | 'assert', options: VerdictToolOptions = {}): VerdictTool {
  let verdict: StepVerdict | undefined;
  const withChecks = !!options.checks && kind !== 'assert';
  const tool = schemaTool({
    description:
      'Conclude the step with the final verdict. passed = the application behaved as required and you verified it. failed = the application did not behave as required. blocked = credentials, environment, or test setup prevented a product verdict; blocked requires errorCode.',
    inputSchema: z.object({
      status: z.enum(['passed', 'failed', 'blocked']),
      summary: z
        .string()
        .min(1)
        .max(MAX_VERDICT_SUMMARY_CHARS)
        .describe(
          'One to three sentences for the next step: what you did, what the screen shows now, and any value it will need (a name or id you created, a message you saw). No page narration; under 400 characters.',
        ),
      errorCode: z
        .enum(MODEL_ERROR_CODES)
        .optional()
        .describe('Why the step failed or what blocked it. Only with status failed or blocked; a passed step carries none.'),
      ...(withChecks ? { verify: verifySchema() } : {}),
    }),
    execute: async (input: { status: StepVerdict['status']; summary: string; errorCode?: (typeof MODEL_ERROR_CODES)[number] | undefined; verify?: unknown }) => {
      if (verdict !== undefined) return 'The step already concluded.';
      if (
        input.status === 'blocked' &&
        (input.errorCode === undefined ||
          !MODEL_BLOCKABLE_CODES.includes(input.errorCode))
      ) {
        return (
          'Rejected: a blocked verdict requires errorCode naming what blocked you ' +
          `(one of ${MODEL_BLOCKABLE_CODES.join(', ')}). ` +
          'If the application itself misbehaved, use status "failed" instead.'
        );
      }
      const ignored = input.status === 'passed' || (kind === 'act' && input.errorCode === 'ASSERTION_INCONCLUSIVE');
      const proposal = withChecks && input.status === 'passed' ? input.verify : undefined;
      const verify = proposal !== undefined && typeof options.checks === 'function'
        ? options.checks(proposal)
        : readChecks(proposal);
      if (typeof verify === 'string') {
        return `Rejected: ${verify}. Do not repeat the action. Observe again, correct verify, or fail the step if the outcome is wrong. If successful but unverifiable, omit verify to finish uncached.`;
      }
      verdict = {
        status: input.status,
        summary: input.summary,
        ...(input.errorCode === undefined || ignored ? {} : { errorCode: input.errorCode }),
        ...(verify === undefined ? {} : { verify }),
      };
      const unchecked = withChecks && input.status === 'passed' && verify === undefined
        ? ' No usable verify came with it, so this step will not replay from the cache.'
        : '';
      if (input.errorCode === undefined || !ignored) return `Step concluded.${unchecked}`;
      return input.status === 'passed'
        ? `Step concluded as passed; the errorCode ${input.errorCode} you sent does not apply to a passed verdict and was ignored.${unchecked}`
        : `Step concluded as ${input.status}; the errorCode ${input.errorCode} you sent applies only to assertions and was ignored.`;
    },
  });
  return {
    tool,
    verdict: () => verdict,
    concluded: () => verdict !== undefined,
  };
}

/** What a tool body runs under; the chassis supplies its loop policy here. */
export interface GrammarToolOptions {
  /**
   * Wraps every tool body. The default runs it as is, so a harness hard stop
   * (budget, timeout, cancel) propagates out of the tool; the chassis's guard
   * instead turns it into text and ends the loop.
   */
  readonly guard?: <T>(body: () => Promise<T>) => Promise<T | string>;
}

interface GrammarToolSetup extends GrammarToolOptions {
  readonly onActionFailed?: ((cause: unknown) => void) | undefined;
  readonly screen?: ScreenPresenter;
  readonly saveScreenshot?: ((file: string) => Promise<string>) | undefined;
  readonly secretsListedByCaller?: boolean | undefined;
}

const NODE_VERBS: readonly {
  readonly verb: NodeActionName;
  readonly tool: string;
  readonly lead: string;
  readonly description: string;
  readonly expectChange?: false;
}[] = [
  {
    verb: 'tap',
    tool: 'tap',
    lead: 'Tapped',
    description:
      'Tap or click one node: the gesture for a button, link, menu item, tab, checkbox, row, or field. The result waits for the effect (a navigation, a route change, a submit) and reports what changed.',
  },
  {
    verb: 'doubleTap',
    tool: 'double_tap',
    lead: 'Double-tapped',
    description:
      'Double-click one node: only for an item that opens or enters editing on the second click, such as a file in a list or a cell in a grid. A button, link, menu item, or field takes tap; double-clicking one clicks it twice.',
  },
  {
    verb: 'longPress',
    tool: 'long_press',
    lead: 'Long-pressed',
    description: 'Press one node and hold: only for a control with a long-press menu or action. Anything else takes tap.',
  },
  {
    verb: 'secondaryTap',
    tool: 'right_click',
    lead: 'Right-clicked',
    description:
      'Right-click one node to open its context menu, and only for that. The menu items it opens, and every button, link, or field, take tap. When nothing opens, the app has no context menu there: look for a menu button or another path instead.',
  },
  {
    verb: 'hover',
    tool: 'hover',
    lead: 'Hovered over',
    description:
      'Move the pointer over one node without clicking: opens what reacts to the pointer resting on it, such as a menu, a flyout, a tooltip, or a control revealed on mouse-over. The result reports what appeared. In a nested menu, hover each level in turn and then tap the item while it is open.',
  },
];

const POINT_TOOLS: readonly {
  readonly verb: PointActionName;
  readonly tool: string;
  readonly does: string;
  readonly byId: string;
}[] = [
  {
    verb: 'tapAt',
    tool: 'tap_at',
    does:
      'Tap a point in the latest screenshot, given as pixel coordinates in that image (x from the left edge, y from the top edge). Aim for the center of the visible part of the target. The bare point is tapped',
    byId: 'tap it by id',
  },
  {
    verb: 'hoverAt',
    tool: 'hover_at',
    does:
      'Move the pointer to a point in the latest screenshot without clicking, for a hover target the screen does not list (a drawn control, a region of an image). The bare point is hovered',
    byId: 'hover it by id',
  },
];

/**
 * AI SDK tools over the harness action grammar, limited to the verbs the
 * target's engine declared. A verb the surface cannot honor is not offered
 * at all, so the model never learns vocabulary it can only be rejected on.
 *
 * Every action returns what it changed on screen. Tool bodies run one at a
 * time in call order, action and its look at the result together, so a turn
 * that batches several actions gets one coherent result per action rather
 * than every result describing the state after the last one.
 */
export const createGrammarTools: (context: StepExecutorContext, options?: GrammarToolOptions) => ToolSet = grammarTools;

function scrollToDefinition(verbs: ActionContext['target']['verbs'], target: z.ZodString) {
  if (!verbs.has('scrollUntil')) {
    return {
      inputSchema: z.object({ target }),
      description: 'Scroll until one listed node is inside the viewport: for a target the screen lists but that sits above or below what is shown (a button past the fold, a row far down a long page). Prefer it to blind scrolling whenever the node has an id.',
    };
  }
  const text = z
    .string()
    .min(1)
    .max(MAX_SCROLL_TO_TEXT_CHARS)
    .describe('The visible text of the node to reach, or a distinctive part of it, e.g. "Row 4322". The list is paged screen by screen until a node reading it is in view; the node need not be listed yet.');
  const direction = z.enum(['up', 'down', 'left', 'right']).optional().describe('Which way to page for text; down by default.');
  if (!verbs.has('scrollTo')) {
    return {
      inputSchema: z.object({ text, direction, target: target.optional().describe('Node id of the list to page; the viewport when omitted.') }),
      description: 'Scroll until a node reading the given text is inside the viewport: the list named by target (or the viewport) is paged screen by screen until it shows, as one action however far, for a row deep in a long or windowed list the screen does not list yet. Prefer it to blind scrolling whenever you know what the target reads.',
    };
  }
  return {
    inputSchema: z.object({
      target: target.optional().describe('Without text, the listed node to bring into view. With text, the list to page; the viewport when omitted.'),
      text: text.optional(),
      direction,
    }),
    description: 'Scroll until a node is inside the viewport. With target alone, one listed node the screen shows above or below the fold (a button past the fold, a row far down the page). With text, a node the screen does not list yet: the list named by target (or the viewport) is paged screen by screen until a node reading that text shows, as one action however far, for a row deep in a long or windowed list. Prefer either to blind scrolling.',
  };
}

function keyboardTarget(targeted: boolean, focused: boolean): 'node' | 'focus' | 'either' {
  if (!targeted) return 'focus';
  return focused ? 'either' : 'node';
}

function typeDescription(mode: 'node' | 'focus' | 'either', canTapAt: boolean): string {
  if (mode === 'node') return 'Type a plain-text value into one input node, replacing its current value. Several fields can be typed in one turn.';
  if (mode === 'focus') return 'Type a plain-text value into whatever has focus. The value is inserted at the caret; set replace to clear it first. Several fields can be typed in one turn.';
  const exact = canTapAt ? ', or call tap_at then type without target for exact placement' : '';
  return `Type a plain-text value into one input node, or into whatever has focus when target is omitted. With target, the value replaces the node's value by default (replace omitted or true); set replace to false to tap the node's center by id and insert where the tap places the caret instead of clearing existing text (in a long or multi-line field the tap may land mid-text; omit target to insert at the current caret${exact}). After tap_at on a field the screen does not list, call type with NO target (not the document or a container id): the value is inserted at the caret of the focused field; set replace to true to clear it first. Several fields can be typed in one turn.`;
}

const PRESS_DESCRIPTIONS = {
  node: 'Send one key (e.g. "Enter", "Escape", "Tab") to one node.',
  focus: 'Send one key (e.g. "Enter", "Escape", "Tab") to whatever has focus.',
  either: 'Send one key (e.g. "Enter", "Escape", "Tab") to one node, or to whatever has focus when target is omitted.',
};

export function grammarTools(
  context: ActionContext,
  options: GrammarToolSetup = {},
): ToolSet {
  const { guard, screen, verbs, inOrder, present, perform, acting } = verbKit(context, options);

  const target = z
    .string()
    .min(1)
    .describe('Node id from any screen in this conversation that is still present, e.g. "n42"');

  const tools: ToolSet = {
    observe: markWaitingTool(screenTool({
      description:
        'Look at the screen again and get what changed since the screen you last received. Action results already include their changes, so call this only after waiting for something in progress, or to check whether a press that commits something (a save, a submit, a delete) went through; never to re-read another action\'s result.',
      inputSchema: z.object({}),
      execute: () => inOrder(() => guard(() => present('Observed.', { expectChange: false, keyboardNote: false }))),
    })),
  };
  const modifiers = z
    .array(z.enum(KEY_MODIFIERS))
    .optional()
    .describe(
      'Keys held while the pointer clicks: "Shift", "Control", "Alt", "Meta", or "ControlOrMeta". A Shift-click extends a selection, a Control-click (Meta on macOS) toggles one item.',
    );
  for (const { verb, tool, lead, description, expectChange } of NODE_VERBS) {
    if (!verbs.has(verb)) continue;
    const holdable = context.target.tapModifiers && isTapActionName(verb);
    tools[tool] = screenTool({
      description: holdable ? `${description} Pass modifiers to hold keys for the click.` : description,
      inputSchema: holdable ? z.object({ target, modifiers }) : z.object({ target }),
      execute: (input: { readonly target: string; readonly modifiers?: readonly KeyModifier[] | undefined }) => {
        const { target: id, modifiers: held } = input;
        const run = (): Promise<void> =>
          isTapActionName(verb) && held !== undefined ? context.actions[verb]({ id }, { modifiers: held }) : context.actions[verb]({ id });
        return acting({ done: `${lead} #${id}.`, attempt: `${tool} #${id}` }, run, expectChange === undefined ? {} : { expectChange });
      },
    });
  }
  if (verbs.has('scrollTo') || verbs.has('scrollUntil')) {
    const { description, inputSchema } = scrollToDefinition(verbs, target);
    tools['scroll_to'] = screenTool({
      description,
      inputSchema,
      execute: (input: { target?: string | undefined; text?: string | undefined; direction?: 'up' | 'down' | 'left' | 'right' | undefined }) => {
        const { target: id, text: reading, direction: way } = input;
        if (reading !== undefined) {
          return acting(
            { done: `Scrolled ${way ?? 'down'} until ${JSON.stringify(reading)} was in view.`, attempt: `scroll_to ${JSON.stringify(reading)}` },
            () => context.actions.scrollUntil(reading, way ?? 'down', id === undefined ? undefined : { id }),
            { expectChange: false },
          );
        }
        if (id !== undefined) return acting({ done: `Scrolled into view #${id}.`, attempt: `scroll_to #${id}` }, () => context.actions.scrollTo({ id }), { expectChange: false });
        throw new TestError('INVALID_ARGUMENT', 'scroll_to takes a listed node id as target, a text to reach, or both');
      },
    });
  }
  const focused = verbs.has('typeText');
  if (verbs.has('type') || focused) {
    const mode = keyboardTarget(verbs.has('type'), focused);
    const canTapAt = verbs.has('tapAt');
    const exactPlacement = canTapAt ? ', or use tap_at then type without target for exact placement' : '';
    tools['type'] = screenTool({
      description: typeDescription(mode, canTapAt),
      inputSchema: z.object({
        ...(mode === 'focus' ? {} : { target: mode === 'either' ? target.optional() : target }),
        value: z.string(),
        ...(focused
          ? {
              replace: z
                .boolean()
                .optional()
                .describe(
                  mode === 'either'
                    ? `Whether to replace existing text before typing. With target, defaults to true (replaces the node's value); set false to tap the target's center by id and insert where the tap places the caret without clearing (omit target to keep the current caret${exactPlacement}). Without target, defaults to false (inserts at the caret); set true to select all and delete before typing.`
                    : 'Select all and delete before typing, for a field that visibly holds text you must remove; default false. Leave it off for an empty field.',
                ),
            }
          : {}),
      }),
      execute: (input) => {
        const id = 'target' in input ? (input.target as string | undefined) : undefined;
        const replace = 'replace' in input ? (input.replace as boolean | undefined) : undefined;
        const { value } = input;
        return id === undefined
          ? acting({ done: 'Typed into the focused field.', attempt: 'type into the focused field' }, () =>
              context.actions.typeText(value, { replace: replace === true }),
            )
          : acting({ done: `Typed into #${id}.`, attempt: `type #${id}` }, () => typeIntoNode(context, screen, { id }, value, `#${id}`, replace));
      },
    });
  }
  const inputs = context.step.inputParams;
  if (verbs.has('type') && inputs !== undefined) {
    tools['type_param'] = screenTool({
      description: 'Use this for fresh inputs. Pass the exact JSON Pointer as param without copying its value into type. ' +
        (inputs.length === 0 ? 'The step message lists the available inputs.' : `Available: ${JSON.stringify(inputs)}.`),
      inputSchema: z.object({ target, param: z.string().min(1) }),
      execute: ({ target: id, param }) =>
        acting({ done: `Typed into #${id}.`, attempt: `type_param #${id}` }, async () => {
          const result = await context.actions.typeParam({ id }, param);
          return result === 'keyboard' ? keyboardOutcome(`#${id}`) : undefined;
        }),
    });
  }
  if (verbs.has('press') || verbs.has('pressKey')) {
    const mode = keyboardTarget(verbs.has('press'), verbs.has('pressKey'));
    const selecting =
      ' Shift with an arrow key extends the selection in a field one step per press, and the screen then shows the selected text as selection="...".';
    const times = z
      .number()
      .int()
      .min(1)
      .max(MAX_PRESS_TIMES)
      .optional()
      .describe(`Press the key this many times in this one call, 1 to ${String(MAX_PRESS_TIMES)}; default 1. Use more to extend a selection or move a caret several steps at once.`);
    const pressed = (key: string, count: number, id: string | undefined) => {
      const where = id === undefined ? '' : ` on #${id}`;
      return count === 1 ? `Pressed ${key}${where}.` : `Pressed ${key} ${String(count)} times${where}.`;
    };
    const pressing = async (key: string, id: string | undefined, count: number): Promise<void> => {
      for (let repeat = 0; repeat < count; repeat += 1) {
        if (id === undefined || (repeat > 0 && verbs.has('pressKey'))) await context.actions.pressKey(key);
        else await context.actions.press({ id }, key);
      }
    };
    tools['press'] = screenTool({
      description: PRESS_DESCRIPTIONS[mode] + selecting,
      inputSchema: z.object({
        ...(mode === 'focus' ? {} : { target: mode === 'either' ? target.optional() : target }),
        key: z.string().min(1).max(64),
        times,
      }),
      execute: (input) => {
        const id = 'target' in input ? (input.target as string | undefined) : undefined;
        const { key, times: count } = input;
        return acting(
          {
            done: pressed(key, count ?? 1, id),
            attempt: id === undefined ? `press ${key}` : `press ${key} on #${id}`,
          },
          () => pressing(key, id, count ?? 1),
          { expectChange: !movesFocusOnly(key) },
        );
      },
    });
  }
  if (verbs.has('dismissKeyboard')) {
    tools['dismiss_keyboard'] = screenTool({
      description: 'Hide the on-screen keyboard when it covers what you need to reach.',
      inputSchema: z.object({}),
      execute: () =>
        acting({ done: 'Requested keyboard dismissal. Check that the target is clear.', attempt: 'dismiss_keyboard' }, () => context.actions.dismissKeyboard(), { expectChange: false, keyboardNote: false }),
    });
  }
  if (verbs.has('select')) {
    tools['select'] = screenTool({
      description: 'Pick one option from a select-like control by its visible label.',
      inputSchema: z.object({ target, value: z.string().min(1) }),
      execute: ({ target: id, value }) =>
        acting({ done: `Selected "${value}" in #${id}.`, attempt: `select "${value}" in #${id}` }, () => context.actions.select({ id }, value)),
    });
  }
  if (verbs.has('check')) {
    tools['check'] = screenTool({
      description:
        'Set a checkbox, switch, or radio to a state: checked true (the default) or false. Unlike tap it never flips a control already in that state, so use it whenever the step names the state to end in.',
      inputSchema: z.object({ target, checked: z.boolean().optional().describe('The state to end in; default true') }),
      execute: ({ target: id, checked }) =>
        acting(
          { done: `${checked === false ? 'Unchecked' : 'Checked'} #${id}.`, attempt: `check #${id}` },
          () => context.actions.check({ id }, checked !== false),
        ),
    });
  }
  if (verbs.has('drag')) {
    tools['drag'] = screenTool({
      description:
        'Drag one node and drop it on another: reorder a list, move a card to a column, drop an item into a zone. The result reports what moved.',
      inputSchema: z.object({ target, to: target.describe('Node id of the drop target') }),
      execute: ({ target: id, to }) => acting({ done: `Dragged #${id} to #${to}.`, attempt: `drag #${id} to #${to}` }, () => context.actions.drag({ id }, { id: to })),
    });
  }
  if (verbs.has('upload')) {
    tools['upload'] = screenTool({
      description:
        `Attach one or more files to a file input node, or to a control that opens a file chooser when clicked (an upload button). Use the project-relative paths the step gives you; when it names none, attach a sample: ${SAMPLE_NAMES.map((name) => `${SAMPLE_PREFIX}${name}`).join(', ')}. Any other file outside the project, a hidden one, or one that does not exist is refused.`,
      inputSchema: z.object({ target, files: z.array(z.string().min(1)).min(1) }),
      execute: ({ target: id, files }) =>
        acting(
          { done: `Uploaded ${listed(files)} to #${id}.`, attempt: `upload ${listed(files)} to #${id}` },
          () => context.actions.upload({ id }, files),
        ),
    });
  }
  if (verbs.has('scroll')) {
    const direction = z.enum(['up', 'down', 'left', 'right']);
    const times = z
      .number()
      .int()
      .min(1)
      .max(MAX_SCROLL_TIMES)
      .optional()
      .describe(`How many screens to scroll in this one call, 1 to ${String(MAX_SCROLL_TIMES)}; default 1. Use more to move far down a long list or feed.`);
    const scrolled = (way: string, count: number, id?: string) => ({
      done: count === 1 ? `Scrolled ${way}.` : `Scrolled ${way} ${String(count)} screens.`,
      attempt: `scroll ${way}${id === undefined ? '' : ` #${id}`}`,
    });
    const scrolling = async (way: 'up' | 'down' | 'left' | 'right', id: string | undefined, count: number): Promise<void> => {
      for (let repeat = 0; repeat < count; repeat += 1) {
        if (repeat > 0) await context.observe();
        await context.actions.scroll(way, id === undefined ? undefined : { id });
      }
    };
    tools['scroll'] = verbs.has('tap')
      ? screenTool({
          description:
            'Scroll the target node by half its size, or scroll the screen by half when target is omitted. On web and mobile, scrolling the screen moves the scroll container under the screen\'s center. The result reports which rows entered or left the tree. For a row far down a long or windowed list, prefer scroll_to with the row\'s text so it pages until the row appears in one action.',
          inputSchema: z.object({ direction, target: target.optional(), times }),
          execute: ({ direction: way, target: id, times: count }) =>
            acting(scrolled(way, count ?? 1, id), () => scrolling(way, id, count ?? 1), { expectChange: false }),
        })
      : screenTool({
          description:
            'Scroll the screen by half. On web and mobile, this moves the scroll container under the screen\'s center. The result reports which rows entered or left the tree. For a row far down a long list, prefer scroll_to with the row\'s text so it pages until the row appears in one action.',
          inputSchema: z.object({ direction, times }),
          execute: ({ direction: way, times: count }) =>
            acting(scrolled(way, count ?? 1), () => scrolling(way, undefined, count ?? 1), { expectChange: false }),
        });
  }
  if (verbs.has('navigate')) {
    tools['navigate'] = screenTool({
      description: 'Navigate to a URL or an app-relative path.',
      inputSchema: z.object({ url: z.string().min(1) }),
      execute: ({ url }) => acting({ done: `Navigated to ${url}.`, attempt: `navigate ${url}` }, () => context.actions.navigate(url)),
    });
  }
  if (verbs.has('back')) {
    tools['back'] = screenTool({
      description: 'Go back one step: the browser history on a page, the in-app back on a device. The result shows the screen you return to.',
      inputSchema: z.object({}),
      execute: () => acting({ done: 'Navigated back.', attempt: 'back' }, () => context.actions.back()),
    });
  }
  if (verbs.has('resize')) {
    const side = (what: string) => z.number().int().min(VIEWPORT_LIMITS.min).max(VIEWPORT_LIMITS.max).describe(`Viewport ${what} in CSS pixels.`);
    tools['resize_viewport'] = screenTool({
      description:
        'Resize the viewport to check how the page lays out at another screen size, e.g. 1440x900 desktop, 768x1024 tablet, 390x844 phone. It stays at that size until resized again. The result shows the screen at the new size; take a screenshot to check the layout itself (overflow, overlap, clipped or hidden content).',
      inputSchema: z.object({ width: side('width'), height: side('height') }),
      execute: ({ width, height }) =>
        acting(
          { done: `Resized the viewport to ${String(width)}x${String(height)}.`, attempt: `resize_viewport ${String(width)}x${String(height)}` },
          () => context.actions.resize({ width, height }),
          { expectChange: false },
        ),
    });
  }
  if (verbs.has('switchTab')) {
    tools['switch_tab'] = screenTool({
      description:
        'Show another open tab. When more than one tab is open, the screen header says which tab you are on and how many there are, numbered from 1 in the order they opened. A tab the app opens stays in the background until you switch to it.',
      inputSchema: z.object({ tab: z.number().int().min(1).describe('The tab number, from 1 in the order the tabs opened.') }),
      execute: ({ tab }) => acting({ done: `Switched to tab ${String(tab)}.`, attempt: `switch_tab ${String(tab)}` }, () => context.actions.switchTab(tab)),
    });
  }
  if (verbs.has('closeTab')) {
    tools['close_tab'] = screenTool({
      description:
        'Close an open tab, numbered as switch_tab counts them. Closing the tab on screen shows the tab that opened it, else the tab shown before it. The last open tab cannot be closed.',
      inputSchema: z.object({ tab: z.number().int().min(1).describe('The tab number, from 1 in the order the tabs opened.') }),
      execute: ({ tab }) => acting({ done: `Closed tab ${String(tab)}.`, attempt: `close_tab ${String(tab)}` }, () => context.actions.closeTab(tab)),
    });
  }
  const description =
    'Attach a screenshot of the current viewport. Use it when the screen lists too little to act on (a canvas, a map, an image, a game, a system sheet) or contradicts what you expect. From then on every action result carries a fresh screenshot too, so you can see what each action did.';
  const look = async (): Promise<ScreenOutput> => screen.present(await context.observe({ pixels: true }));
  const save = options.saveScreenshot;
  tools['screenshot'] =
    save === undefined
      ?
        markWaitingTool(screenTool({ description, inputSchema: z.object({}), execute: () => inOrder(() => guard(look)) }))
      : screenTool({
          description: `${description} With path, also saves the masked full-resolution screenshot as a PNG file and returns its absolute path.`,
          inputSchema: z.object({
            path: z.string().regex(/\.png$/i, 'a .png file').optional().describe('PNG file to save it to, inside the project and relative to its root, e.g. "screenshots/checkout.png"'),
          }),
          execute: ({ path }) =>
            inOrder(() =>
              guard(async () => {
                const shown = await look();
                if (path === undefined) return shown;
                const saved = `Saved to ${await save(path)}`;
                return typeof shown === 'string' ? `${shown}\n${saved}` : { ...shown, text: `${shown.text}\n${saved}` };
              }),
            ),
        });
  Object.assign(tools, createPointTools(context, { screen, inOrder, perform }));
  const secrets = context.step.secrets;
  const listedByCaller = options.secretsListedByCaller === true;
  if (verbs.has('typeSecret') && (listedByCaller || secrets.length > 0)) {
    tools['type_secret'] = screenTool({
      description:
        'Fill one declared secret into an input by its name; the plaintext never passes through you. A password fills only a password field; a generic-secret fills any editable input. ' +
        (listedByCaller
          ? 'The step message lists the secrets it declares.'
          : `Available: ${secrets.map((secret) => `"${secret.name}" (${secret.purpose})`).join(', ')}.`),
      inputSchema: z.object({ target, name: z.string().min(1) }),
      execute: ({ target: id, name }) =>
        acting(
          { done: `Filled secret "${name}" into #${id}; its value is masked in every observation.`, attempt: `type_secret "${name}" into #${id}` },
          () => context.actions.typeSecret({ id }, name),
          { expectChange: false },
        ),
    });
  }
  for (const tool of Object.values(tools)) Object.assign(tool, { [RECORDED_BY_HARNESS]: tool.execute });
  if (context.verifyOnly === true) {
    return Object.fromEntries(Object.entries(tools).filter(([name]) => name === 'observe' || name === 'screenshot'));
  }
  if (context.step.kind !== 'assert') return tools;
  return Object.fromEntries(
    Object.entries(tools).filter(([name]) => name in READ_ONLY_GRAMMAR && (name !== 'screenshot' || context.step.vision !== false)),
  );
}

async function typeIntoNode(
  context: ActionContext,
  screen: ScreenPresenter,
  target: { readonly id: string },
  value: string,
  label: string,
  replace?: boolean,
): Promise<ActionOutcome | undefined> {
  if (replace === false) {
    if (!context.target.verbs.has('typeText') || !context.target.verbs.has('tap')) {
      throw new TestError(
        'UNSUPPORTED_CAPABILITY',
        'type with target and replace: false requires tap and keyboard support on this engine',
      );
    }
    await context.actions.tap(target);
    await context.actions.typeText(value, { replace: false });
    const line = screen.listedLine(target.id);
    if (line !== undefined && !hasListedEditableValue(line)) {
      return { lead: `Typed into ${label}.`, expectChange: false };
    }
    return undefined;
  }
  const result = await fillWithKeyboardRecovery(
    () => context.actions.type(target, value),
    context.actions,
    target,
    value,
    context.target.verbs.has('typeText') && context.target.verbs.has('tap'),
  );
  return result === 'keyboard' ? keyboardOutcome(label) : undefined;
}

const LISTED_INPUT_ROLE = /^#\S+\s+(?:textbox|searchbox|combobox|spinbutton)(?:\s|$)/;

function hasListedEditableValue(line: string): boolean {
  if (LISTED_INPUT_ROLE.test(line)) return true;
  const unquoted = line.replace(/"(?:\\.|[^"\\])*"/g, '""');
  return /(?:^|\s)value=(?:""|<secure>)(?:\s|$)/.test(unquoted);
}

function keyboardOutcome(label: string): ActionOutcome {
  return {
    lead: `${label} ${TYPED_THROUGH_KEYBOARD}. The tree does not list this node's text, so an unchanged listing says nothing about the typing: verify it through the app's reaction or a screenshot.`,
    expectChange: false,
  };
}

const TYPED_THROUGH_KEYBOARD = 'is not an input; tapped it to focus it and typed through the keyboard';

export function typedThroughKeyboard(result: string): boolean {
  return (result.split('\n', 1)[0] ?? '').includes(TYPED_THROUGH_KEYBOARD);
}

function createPointTools(
  context: ActionContext,
  kit: Pick<ReturnType<typeof verbKit>, 'screen' | 'inOrder' | 'perform'>,
): ToolSet {
  const { screen, inOrder, perform } = kit;
  const verbs = context.target.verbs;
  const keyboard = verbs.has('typeText');
  const x = z.number().describe('x in the latest screenshot, pixels from the left edge');
  const y = z.number().describe('y in the latest screenshot, pixels from the top edge');
  const at = (px: number, py: number) => `(${String(px)}, ${String(py)})`;

  const pointOf = (px: number, py: number, verb: string): ViewportPoint | string => {
    const shot = screen.latestScreenshot;
    if (shot === undefined) {
      return `No screenshot has been taken in this step: ${verb} coordinates are pixels of the latest screenshot. Call screenshot first, or act on a listed node by id.`;
    }
    return imagePointToViewport({ x: px, y: py }, shot.pixels, shot.viewport);
  };

  const atPoint = (
    verb: string,
    px: number,
    py: number,
    action: (point: ViewportPoint) => Promise<string | ActionOutcome | void>,
  ): Promise<ScreenOutput | string> =>
    inOrder(() => {
      const point = pointOf(px, py, verb);
      if (typeof point === 'string') return Promise.resolve(point);
      return perform(pointAttempt(verb, at(px, py)), () => action(point));
    });

  const controlAt = async (point: ViewportPoint, verb: string) => {
    const hit = await context.actions.hitTest(point);
    if (hit.control === undefined) {
      throw new Error(`${hit.summary}; ${verb} needs a control the screen lists. Tap the target first, or aim at the control itself.`);
    }
    return { control: hit.control, summary: hit.summary };
  };

  const focusAt = async (point: ViewportPoint, px: number, py: number, verb: string) => {
    const hit = await context.actions.hitTest(point);
    if (hit.control !== undefined) return { kind: 'control' as const, control: hit.control, summary: hit.summary };
    if (!keyboard) {
      throw new Error(`${hit.summary}; ${verb} needs a control the screen lists. Tap the target first, or aim at the control itself.`);
    }
    await context.actions.tapAt(point);
    return { kind: 'focused' as const, summary: `the field at ${at(px, py)} (tapped to focus it; ${hit.summary})` };
  };

  const tools: ToolSet = {};
  for (const { verb, tool, does, byId } of POINT_TOOLS) {
    if (!verbs.has(POINT_VERBS[verb].node) && !verbs.has(verb)) continue;
    tools[tool] = screenTool({
      description:
        does +
        (verbs.has(verb) ? '.' : ', which this engine cannot do: the point must land on a listed control.') +
        ` Last resort: when the screen lists the target, ${byId}.` +
        (verb === 'tapAt' && verbs.has(verb) && verbs.has('dismissKeyboard')
          ? ' If the keyboard blocks the tap by id and you cannot dismiss it or scroll the target clear, tap an exposed part only if you can clearly see it in a fresh screenshot.'
          : ''),
      inputSchema: z.object({ x, y }),
      execute: ({ x: px, y: py }) => atPoint(tool, px, py, async (point) => (await context.actions[verb](point)).summary),
    });
  }
  const between = (
    verb: string,
    { x: px, y: py, to_x: qx, to_y: qy }: { x: number; y: number; to_x: number; to_y: number },
    action: (from: ViewportPoint, to: ViewportPoint) => Promise<PointDragResult>,
  ): Promise<ScreenOutput | string> =>
    inOrder(() => {
      const from = pointOf(px, py, verb);
      if (typeof from === 'string') return Promise.resolve(from);
      const to = pointOf(qx, qy, verb);
      if (typeof to === 'string') return Promise.resolve(to);
      return perform(pointAttempt(verb, `${at(px, py)} to ${at(qx, qy)}`), async () => (await action(from, to)).summary);
    });
  if (verbs.has('drag') || verbs.has('dragAt')) {
    tools['drag_at'] = screenTool({
      description:
        'Drag from one point in the latest screenshot to another, for a drag the screen does not list: a shape on a canvas, a pin on a map, a card dropped on an empty spot. Both points are pixel coordinates in that image (x from the left edge, y from the top edge). Start on the center of what you drag. The bare points are dragged' +
        (verbs.has('dragAt') ? '.' : ', which this engine cannot do: the points must land on two different listed controls.') +
        ' Last resort: when the screen lists what you drag and where it goes, use drag by id.',
      inputSchema: z.object({
        x,
        y,
        to_x: z.number().describe('x of the drop point in the latest screenshot, pixels from the left edge'),
        to_y: z.number().describe('y of the drop point in the latest screenshot, pixels from the top edge'),
      }),
      execute: (input) => between('drag_at', input, (from, to) => context.actions.dragAt(from, to)),
    });
  }
  if (verbs.has('swipeAt') && !verbs.has('dragAt')) {
    tools['swipe_at'] = screenTool({
      description:
        'Swipe a finger from one point in the latest screenshot to another, e.g. to reveal a row action (swipe the row far left), move a card, or dismiss a sheet. Both points are pixel coordinates in that image (x from the left edge, y from the top edge). To move through a list, use scroll.',
      inputSchema: z.object({
        x,
        y,
        to_x: z.number().describe('x of the point the swipe ends on in the latest screenshot, pixels from the left edge'),
        to_y: z.number().describe('y of the point the swipe ends on in the latest screenshot, pixels from the top edge'),
      }),
      execute: (input) => between('swipe_at', input, (from, to) => context.actions.swipeAt(from, to)),
    });
  }
  if (verbs.has('type') || keyboard) {
    const canTapAt = verbs.has('tapAt');
    tools['type_at'] = screenTool({
      description: keyboard
        ? `Type a plain-text value into the field at a point in the latest screenshot, for a field the screen does not list. A listed input under the point is acted on by id, replacing its value unless replace is false (which taps the control's center by id and inserts through the keyboard${canTapAt ? '; use tap_at then type without target to place the caret at an exact point' : ''}). Anything else is tapped at the point to focus it and typed into through the keyboard, inserting at the caret unless replace is set. Last resort: when the screen lists the field, type by id.`
        : 'Type a plain-text value into the input at a point in the latest screenshot, replacing its value. Aim at the field itself; a point on nothing listed fails. Last resort: when the screen lists the field, type by id.',
      inputSchema: z.object({
        x,
        y,
        value: z.string(),
        ...(keyboard
          ? {
              replace: z
                .boolean()
                .optional()
                .describe(
                  `Whether to replace existing text before typing. On a listed control, defaults to true (replaces its value); set false to tap the control's center by id (not at x, y) and insert where that tap places the caret${canTapAt ? ' (use tap_at then type without target for exact caret placement)' : ''}. On an unlisted point, defaults to false (inserts at the caret); set true to select all and delete before typing.`,
                ),
            }
          : {}),
      }),
      execute: ({ x: px, y: py, value, ...rest }) =>
        atPoint('type_at', px, py, async (point) => {
          const replace = (rest as { replace?: boolean }).replace;
          const found = await focusAt(point, px, py, 'type_at');
          if (found.kind === 'control') {
            const note = await typeIntoNode(context, screen, found.control, value, found.summary, replace);
            if (note !== undefined) return note;
          } else {
            await context.actions.typeText(value, { replace: replace === true });
          }
          return `Typed into ${found.summary}.`;
        }),
    });
  }
  if (verbs.has('press') || verbs.has('pressKey')) {
    tools['press_at'] = screenTool({
      description:
        'Send one key (e.g. "Enter", "Escape", "Tab") to the control at a point in the latest screenshot, for a control the screen does not list.' +
        (keyboard ? ' A listed control under the point gets the key by id; anything else is tapped to focus it and the key goes through the keyboard.' : '') +
        ' Last resort: when the screen lists the control, press by id.',
      inputSchema: z.object({ x, y, key: z.string().min(1).max(64) }),
      execute: ({ x: px, y: py, key }) =>
        atPoint('press_at', px, py, async (point) => {
          const found = await focusAt(point, px, py, 'press_at');
          if (found.kind === 'control') await context.actions.press(found.control, key);
          else await context.actions.pressKey(key);
          return `Pressed ${key} on ${found.summary}.`;
        }),
    });
  }
  if (verbs.has('select')) {
    tools['select_at'] = screenTool({
      description:
        'Pick one option, by its visible label, from the select-like control at a point in the latest screenshot. Last resort: when the screen lists the select, use select by id.',
      inputSchema: z.object({ x, y, value: z.string().min(1) }),
      execute: ({ x: px, y: py, value }) =>
        atPoint('select_at', px, py, async (point) => {
          const hit = await controlAt(point, 'select_at');
          await context.actions.select(hit.control, value);
          return `Selected "${value}" in ${hit.summary}.`;
        }),
    });
  }
  return tools;
}

function verbKit(context: ActionContext, options: GrammarToolSetup) {
  const guard = options.guard ?? (<T>(body: () => Promise<T>) => body());
  const screen: ScreenPresenter = options.screen ?? new ScreenPresenter();
  const queue = new OperationQueue();
  const inOrder = <T>(body: () => Promise<T>): Promise<T> => queue.run(body);
  const present = async (lead: string, update: ScreenUpdate = {}): Promise<ScreenOutput> =>
    screen.present(await context.observe({ pixels: screen.showingPixels }), { lead: redactToolResult(context, lead), ...update });
  const perform = (
    label: ActionLabel,
    action: () => Promise<string | ActionOutcome | void>,
    { expectChange = true, ...update }: ScreenUpdate = {},
  ): Promise<ScreenOutput | string> =>
    guard(async () => {
      let outcome: ActionOutcome = { lead: label.done, expectChange };
      try {
        const returned = await action();
        if (typeof returned === 'string') outcome = { lead: returned, expectChange };
        else if (returned !== undefined) outcome = { lead: returned.lead, expectChange: returned.expectChange ?? expectChange };
      } catch (cause) {
        if (isRuntimeHardStop(cause)) throw cause;
        const failed = await present(failureLead(label, cause));
        options.onActionFailed?.(cause);
        return failed;
      }
      return present(outcome.lead, { expectChange: outcome.expectChange, ...update });
    });
  const acting = (
    label: ActionLabel,
    action: () => Promise<string | ActionOutcome | void>,
    update: ScreenUpdate = {},
  ): Promise<ScreenOutput | string> => inOrder(() => perform(label, action, update));
  return { guard, screen, verbs: context.target.verbs, inOrder, present, perform, acting };
}

interface ActionLabel {
  readonly done: string;
  readonly attempt: string;
}

function failureLead(label: ActionLabel, cause: unknown): string {
  return `${label.attempt} failed: ${codedMessage(cause)}`;
}

function pointAttempt(tool: string, point: string): ActionLabel {
  return { done: `${tool} ${point}`, attempt: `${tool} ${point}` };
}

function listed(files: readonly string[]): string {
  return files.map((file) => JSON.stringify(file)).join(', ');
}

type ScreenUpdate = Omit<ScreenUpdateOptions, 'lead'>;

interface ActionOutcome {
  readonly lead: string;
  readonly expectChange?: boolean | undefined;
}

export interface ModelCallTracker {
  onStepStart(): void;
  onStepEnd(step: Pick<StepResult<ToolSet>, 'usage' | 'providerMetadata' | 'reasoningText'>): void;
}

export function trackModelCalls(
  context: StepExecutorContext,
  model?: { readonly provider?: string; readonly modelId?: string },
): ModelCallTracker {
  let turnStartedMs = Date.now();
  return {
    onStepStart: () => {
      turnStartedMs = Date.now();
    },
    onStepEnd: (step) => {
      const estimatedCostUsd = readCost(step.providerMetadata);
      context.budgets.recordModelCall({
        ...(step.usage.inputTokens === undefined ? {} : { inputTokens: step.usage.inputTokens }),
        ...(step.usage.outputTokens === undefined ? {} : { outputTokens: step.usage.outputTokens }),
        ...cacheTokenFields(step.usage),
        startedAt: new Date(turnStartedMs).toISOString(),
        durationMs: Date.now() - turnStartedMs,
        ...(typeof model?.provider === 'string' ? { provider: model.provider } : {}),
        ...(typeof model?.modelId === 'string' ? { modelId: model.modelId } : {}),
        ...(estimatedCostUsd === undefined ? {} : { estimatedCostUsd }),
        ...(step.reasoningText === undefined ? {} : { reasoning: step.reasoningText }),
      });
    },
  };
}
