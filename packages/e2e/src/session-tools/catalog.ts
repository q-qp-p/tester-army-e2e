/**
 * The catalog of a live session: every tool `call` can run, as AI SDK tools.
 * `observe` shows the whole screen, the grammar is what the target's engine
 * honors, `screenshot` (which also saves a file when given a path) and the
 * point tools (`tap_at`, `hover_at`, `drag_at`, `swipe_at`, `type_at`, `press_at`,
 * `select_at`) among it, `locate` tries a semantic
 * locator the way a test would, `run_code` runs JavaScript whose test lines run on
 * the session's fixtures, `test_lines` returns the test line every action
 * printed (`test-lines.ts`), the point tools' among them, and the lines `run_code` passed,
 * `start_recording` and `stop_recording` follow when the engine records video,
 * and the project's own tools come last. The config load refuses a project
 * tool named like a built-in; should one reach here anyway, the built-in
 * wins and the project tool is neither listed nor reachable, the precedence
 * the testing agent's toolset applies.
 */

import { copyFileSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { ToolSet } from 'ai';
import { z } from 'zod';
import { createProjectTools } from '@e2e-dev/core/lib/agent/default-agent';
import type { ExecutorNode, StepExecutorContext } from '@e2e-dev/core/lib/agent/executor';
import { projectTree, redactNode, type NodeRedaction } from '@e2e-dev/core/lib/agent/observation';
import { imagePointToViewport } from '@e2e-dev/core/lib/agent/point-tap';
import { GRAMMAR_TOOL_NAMES } from '@e2e-dev/core/lib/agent/action-names';
import { grammarTools } from '@e2e-dev/core/lib/agent/primitives';
import type { ScreenPresenter } from '@e2e-dev/core/lib/agent/screen-update';
import type { LocatorExpression, SemanticNode, TargetSession } from '@e2e-dev/core/lib/engine/surface';
import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';
import { relativeToProjectRoot } from '@e2e-dev/core/lib/internal/paths';
import { describeExpression, roleQuery, testIdQuery, textQuery } from '@e2e-dev/core/lib/locator/expression';
import type { LocatorEngine } from '@e2e-dev/core/lib/locator/engine';
import type { AgentTool, Role } from '@e2e-dev/core/lib/types';
import { recordingTools, type RecordingControls } from './recording.ts';
import { SessionTestLines, type TestLineFills } from './test-lines.ts';
import { runCodeTool, type RunCodeSession } from './run-code.ts';

/** How many matching nodes `locate` describes. */
const MAX_LOCATE_NODES = 10;
/** True for a grammar tool name, whether or not this session's engine declares the verb: a missing one is not a typo. */
export function isGrammarVerb(name: string): boolean {
  return GRAMMAR_TOOL_NAMES.has(name);
}

export interface SessionCatalog {
  /** Every tool `call` can run, in the order `tools` lists them. */
  readonly tools: ToolSet;
  /** The tools that change nothing on the app. */
  readonly readOnly: ReadonlySet<string>;
  /** The project's own tools among them. */
  readonly project: ReadonlySet<string>;
  /** The step context the tools run on, keeping every observation for the test lines; the first screen is read through it too. */
  readonly context: StepExecutorContext;
  /** The test lines the session's actions printed and `run_code` passed. */
  readonly lines: SessionTestLines;
}

export interface CatalogOptions {
  readonly context: StepExecutorContext;
  readonly screen: ScreenPresenter;
  readonly locator: Pick<LocatorEngine, 'resolveNow' | 'operation'>;
  readonly session: Pick<TargetSession, 'read'> & {
    readonly artifacts: Pick<TargetSession['artifacts'], 'screenshot'>;
  };
  /** The agent's project tools (`agents.<name>.tools`), served beside the built-in ones. */
  readonly tools: Readonly<Record<string, AgentTool>>;
  /** The attempt's secret ledger: what `locate` shows of a node passes through it, as `observe` does. */
  readonly redaction: NodeRedaction;
  /** Where a relative `screenshot` path resolves. */
  readonly projectRoot: string;
  /** Set to the attempt's artifact directory to allow `screenshot` to save a file. */
  readonly attemptDir?: string;
  /** The session's recorder, when the engine records video. */
  readonly recorder: RecordingControls | undefined;
  /** The target's app URL, which a navigation's test line is made relative to. */
  readonly appBase?: { readonly href: string; readonly origin: string } | undefined;
  /** The credentials and secrets a fill's test line names. */
  readonly fills?: TestLineFills | undefined;
  /** The test the session ran first, as `file:line`, which its test lines carry on from. */
  readonly testRan?: string | undefined;
  /** Whether the session is attached to a held running test (`screen.pause()` or `--step`). */
  readonly attached?: boolean | undefined;
  /** Whether the session's agent has a model or custom executor configured. */
  readonly hasAgent?: boolean | undefined;
  readonly warn: (message: string) => void;
  /** Told the cause of every grammar action that failed into a result. */
  readonly onActionFailed?: ((cause: unknown) => void) | undefined;
  /** Told the code a `run_code` call failed with: its result is rendered text, which carries no code of its own. */
  readonly onRunCodeFailed?: ((code: string) => void) | undefined;
  /** The attempt's fixtures and what guards them, for `run_code`; without them the catalog has no `run_code`. */
  readonly runCode?: RunCodeSession | undefined;
}

/** Builds the session's catalog from the step context and the target. */
export function createSessionCatalog(options: CatalogOptions): SessionCatalog {
  const { screen, locator, attemptDir } = options;
  const lines = new SessionTestLines({
    query: locateQuery,
    resolve: (expression) => locator.resolveNow(expression),
    read: (ref) => options.session.read(ref, locator.operation()),
    redact: options.redaction.redact,
    // The point tools read their points off the screenshot the presenter last sent.
    pointOf: (x, y) => {
      const shot = screen.latestScreenshot;
      return shot === undefined ? undefined : imagePointToViewport({ x, y }, shot.pixels, shot.viewport);
    },
    appBase: options.appBase,
    fills: options.fills,
    engineFixtures: options.runCode?.engineFixtures,
    testRan: options.testRan,
    attached: options.attached,
    hasAgent: options.hasAgent,
  });
  const context = lines.watch(options.context);
  // The grammar's own observe reports a diff for the model loop; the
  // session's shows the whole screen, so it replaces the grammar's.
  const { observe: _diffObserve, ...verbs } = grammarTools(context, {
    screen,
    onActionFailed: options.onActionFailed,
    ...(attemptDir === undefined ? {} : { saveScreenshot: (file: string) => saveScreenshot(options, attemptDir, file) }),
  });
  const recording = options.recorder === undefined ? {} : recordingTools(options.recorder);
  const builtIn: ToolSet = {
    observe: fullObserveTool(context, screen),
    ...lines.wrap(verbs),
    locate: locateTool(locator, options.session, options.redaction),
    ...(options.runCode === undefined ? {} : { run_code: runCodeTool({ ...options.runCode, context, screen, record: (passed) => lines.ran(passed), onFailed: options.onRunCodeFailed }) }),
    test_lines: lines.tool(),
    ...recording,
  };
  const defined = options.tools;
  const readOnly = new Set(['observe', 'locate', 'test_lines', 'screenshot']);
  const project: ToolSet = {};
  for (const [name, tool] of Object.entries(createProjectTools(context, defined))) {
    if (Object.hasOwn(builtIn, name)) {
      options.warn(`project tool "${name}" is not served over MCP: the name belongs to a built-in session tool`);
      continue;
    }
    project[name] = tool;
    if (defined[name]?.annotations.mutates === false) readOnly.add(name);
  }
  return { tools: { ...builtIn, ...project }, readOnly, project: new Set(Object.keys(project)), context, lines };
}

/**
 * Saves the engine's masked screenshot, the one `app.screenshot` keeps, to
 * `file` resolved against the project root, and returns the absolute path.
 * As with `upload`, a path outside the project or under a hidden directory
 * is refused.
 */
async function saveScreenshot(
  options: Pick<CatalogOptions, 'projectRoot' | 'session' | 'locator' | 'redaction'>,
  attemptDir: string,
  file: string,
): Promise<string> {
  const destination = path.resolve(options.projectRoot, file);
  const relative = relativeToProjectRoot(options.projectRoot, destination);
  if (relative === undefined) throw new ConfigurationError('POLICY_DENIED', `${JSON.stringify(file)} is outside the project root; screenshots are saved inside the project`);
  if (relative.split(path.sep).some((segment) => segment.startsWith('.'))) {
    throw new ConfigurationError('POLICY_DENIED', `${JSON.stringify(file)} is a hidden file or sits under a hidden directory; screenshots are never saved there`);
  }
  if (options.redaction.redact(relative) !== relative) {
    throw new ConfigurationError('POLICY_DENIED', 'screenshot paths cannot contain a secret value');
  }

  const source = path.join(
    attemptDir,
    await options.session.artifacts.screenshot(
      path.basename(destination, path.extname(destination)),
      options.locator.operation(),
    ),
  );
  mkdirSync(path.dirname(destination), { recursive: true });
  copyFileSync(source, destination);
  rmSync(source, { force: true });
  return destination;
}

/**
 * The session's `observe`: the whole screen, every time, folded as the
 * session's presenter folds it. Action results report what changed since the
 * last screen, as they do for the testing agent; a coding agent that asks to
 * look wants the whole screen, and the presenter takes it as the new
 * baseline for later changes.
 */
function fullObserveTool(context: Pick<StepExecutorContext, 'observe'>, screen: Pick<ScreenPresenter, 'initial'>): ToolSet[string] {
  return {
    description:
      'Look at the whole current screen: each node with its id, role, name, and state. On a large screen, hidden nodes and long runs of like nodes are counted on one line each; read those with run_code. Action results report only what changed since the last screen; call this to see the whole screen again, or after waiting for something in progress.',
    inputSchema: z.object({}).strict(),
    execute: async () => screen.initial(await context.observe()),
  };
}

/** The session's `locate`: a semantic locator tried against the live screen, with the verdict a test would get. */
function locateTool(locator: CatalogOptions['locator'], session: Pick<TargetSession, 'read'>, redaction: NodeRedaction): ToolSet[string] {
  return {
    description:
      'Try a semantic locator against the live screen before writing it into a test. It runs screen.getByRole(role, name), getByText, getByLabel, getByPlaceholder, or getByTestId, and returns how many nodes match and which, plus the test code to use. Exactly one of role, text, label, placeholder, or testId; name narrows a role query. Matching is exact unless exact is false.',
    inputSchema: z.object({
      role: z.string().min(1).optional().describe('ARIA role, e.g. "button", "textbox", "link"'),
      name: z.string().min(1).optional().describe('Accessible name, with role'),
      text: z.string().min(1).optional(),
      label: z.string().min(1).optional(),
      placeholder: z.string().min(1).optional(),
      testId: z.string().min(1).optional(),
      exact: z.boolean().optional().describe('false for substring, case-insensitive matching'),
    }).strict(),
    execute: async (args: LocateArgs) => {
      const query = locateQuery(args);
      const refs = await locator.resolveNow(query.expression);
      const read: SemanticNode[] = [];
      for (const ref of refs.slice(0, MAX_LOCATE_NODES)) {
        read.push(await session.read(ref, locator.operation()));
      }
      return describeLocate(query, refs.length, read, redaction);
    },
  };
}

export interface LocateArgs {
  readonly role?: string | undefined;
  readonly name?: string | undefined;
  readonly text?: string | undefined;
  readonly label?: string | undefined;
  readonly placeholder?: string | undefined;
  readonly testId?: string | undefined;
  readonly exact?: boolean | undefined;
}

export interface LocateQuery {
  readonly expression: LocatorExpression;
  readonly code: string;
  /** What to try when nothing matches. */
  readonly notFound: string;
}

/** Builds the expression and the matching `screen.*` call from the tool arguments. */
export function locateQuery(args: LocateArgs): LocateQuery {
  const exact = args.exact !== false;
  const { role, name, text, label, placeholder, testId } = args;
  const given = [role, text, label, placeholder, testId].filter((value) => value !== undefined).length;
  if (given !== 1) {
    throw new ConfigurationError('INVALID_ARGUMENT', 'locate needs exactly one of role, text, label, placeholder, or testId');
  }
  const notFound = `Check the accessible name in the observation (observe)${exact ? ', or loosen the match with exact: false' : ''}.`;
  if (role !== undefined) {
    const options = name === undefined ? '' : `, ${JSON.stringify(name)}${exact ? '' : ', { exact: false }'}`;
    return {
      expression: roleQuery(role as Role, name === undefined ? undefined : { name, exact }, undefined),
      code: `screen.getByRole(${JSON.stringify(role)}${options})`,
      notFound: name !== undefined && CONTENT_NAMED_ROLES.has(role) ? contentNameNotFound(role, name, exact) : notFound,
    };
  }
  if (name !== undefined) throw new ConfigurationError('INVALID_ARGUMENT', 'name only narrows a role query');
  if (testId !== undefined) return { expression: testIdQuery(testId, undefined, undefined), code: `screen.getByTestId(${JSON.stringify(testId)})`, notFound };
  const options = exact ? '' : `, { exact: false }`;
  if (text !== undefined) return { expression: textQuery('text', text, { exact }, undefined), code: `screen.getByText(${JSON.stringify(text)}${options})`, notFound };
  if (label !== undefined) return { expression: textQuery('label', label, { exact }, undefined), code: `screen.getByLabel(${JSON.stringify(label)}${options})`, notFound };
  return { expression: textQuery('placeholder', placeholder!, { exact }, undefined), code: `screen.getByPlaceholder(${JSON.stringify(placeholder)}${options})`, notFound };
}

/**
 * Roles `observe` names from their text even though the platform gives them no
 * accessible name, so a message or list row reads as one line. A name read off
 * such a node is text no role query matches.
 */
const CONTENT_NAMED_ROLES: ReadonlySet<string> = new Set(['status', 'alert', 'listitem']);

/** The zero-match advice for a content-named role: match the text instead of retrying it as a name. */
function contentNameNotFound(role: string, name: string, exact: boolean): string {
  const quoted = JSON.stringify(name);
  const article = /^[aeiou]/.test(role) ? 'an' : 'a';
  const text = `screen.getByText(${quoted}${exact ? '' : ', { exact: false }'})`;
  return `A role query matches the accessible name only, and observe shows ${article} ${role} by its text in its place. If ${quoted} is that text, use screen.getByRole(${JSON.stringify(role)}).filter({ hasText: ${quoted} }) or ${text}.${exact ? ' Otherwise loosen the match with exact: false.' : ''}`;
}

/** Renders a locate result: the count, the verdict a test would get, and the nodes, each through the attempt's redactor. */
export function describeLocate(query: LocateQuery, count: number, nodes: readonly SemanticNode[], redaction: NodeRedaction): string {
  const lines = [`${count === 1 ? '1 node matches' : `${count} nodes match`} ${describeExpression(query.expression)}.`];
  if (count === 1) lines.push(`Use: ${query.code}`);
  else if (count === 0) lines.push(`A test using this locator would fail with LOCATOR_NOT_FOUND. ${query.notFound}`);
  else lines.push(`A test action on ${query.code} would fail with LOCATOR_AMBIGUOUS. Narrow it with a name, getByRole(role, name), .filter({ hasText }), .first(), or .nth(i), or scope it under a container.`);
  for (const node of nodes) lines.push(`- ${describeNode(projectTree(redactNode(node, redaction)))}`);
  if (count > nodes.length) lines.push(`- and ${count - nodes.length} more`);
  return lines.join('\n');
}

/**
 * A located node by what names it, from the projection `observe` hands an
 * executor: name, text, and value have passed the secret ledger and a secure
 * node carries no value. Located refs are not observation ids, so none is shown,
 * and neither is `empty`, a state engines add to a located node for
 * `toBeEmpty` alone, which an observation never carries.
 */
function describeNode(node: ExecutorNode): string {
  const parts = [node.role ?? 'node'];
  if (node.name !== undefined && node.name !== '') parts.push(JSON.stringify(node.name));
  if (node.text !== undefined && node.text !== '' && node.text !== node.name) parts.push(`text ${JSON.stringify(node.text)}`);
  if (node.value !== undefined) parts.push(`value ${JSON.stringify(node.value)}`);
  const states = Object.entries(node.states ?? {})
    .filter(([key, value]) => value === true && key !== 'empty')
    .map(([key]) => key);
  if (states.length > 0) parts.push(`[${states.join(', ')}]`);
  return parts.join(' ');
}
