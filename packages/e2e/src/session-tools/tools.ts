import type { JSONSchema7, Tool, ToolExecutionOptions, ToolSet } from 'ai';
import type { z } from 'zod';
import { loadAiSdk, loadAiSdkIfInstalled, loadedAiSdk } from '@e2e-dev/core/lib/agent/ai-sdk';
import { GRAMMAR_TOOL_NAMES } from '@e2e-dev/core/lib/agent/action-names';
import type { ExecutorObservation } from '@e2e-dev/core/lib/agent/executor';
import { isFailedResult } from '@e2e-dev/core/lib/agent/loop-guards';
import { ScreenPresenter } from '@e2e-dev/core/lib/agent/screen-update';
import { codedMessage, ConfigurationError, errorMessage, InfrastructureError } from '@e2e-dev/core/lib/internal/errors';
import { describeIssue } from '@e2e-dev/core/lib/internal/standard-schema';
import { redactError } from '@e2e-dev/core/lib/run/secrecy';
import type { StandardSchemaV1 } from '@e2e-dev/core/lib/types';
import { isPromiseLike } from '../internal/promise-like.ts';
import { sessionHints, type SessionGateway } from './surface.ts';
import type { ToolContract } from './tool-contract.ts';

export type McpContent =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly data: string; readonly mimeType: string };

export interface McpToolResult {
  readonly content: McpContent[];
  readonly isError?: boolean;
  [key: string]: unknown;
}

export interface McpToolCallExtra {
  readonly signal: AbortSignal;
}

export interface McpToolSpec<Shape extends z.ZodRawShape = z.ZodRawShape> {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: z.ZodObject<Shape>;
  readonly readOnly: boolean;
  readonly openWorld: boolean;
  call(args: z.infer<z.ZodObject<Shape>>, extra: McpToolCallExtra): Promise<McpToolResult>;
}

export function defineMcpTool<Shape extends z.ZodRawShape>(spec: McpToolSpec<Shape>): McpToolSpec<Shape> {
  return spec;
}

export function textResult(text: string): McpToolResult {
  return { content: [{ type: 'text', text }] };
}

export function errorResult(cause: unknown): McpToolResult {
  return { content: [{ type: 'text', text: codedMessage(cause) }], isError: true };
}

export function actionResult(name: string, result: McpToolResult, recordedFailure: boolean): McpToolResult {
  if (!GRAMMAR_TOOL_NAMES.has(name)) return result;
  if (recordedFailure) return { ...result, isError: true };
  const lead = result.content.find((part) => part.type === 'text');
  return lead !== undefined && isFailedResult(name, lead.text) ? { ...result, isError: true } : result;
}

const SAFE_IMAGE_MIME = /^image\/[a-z0-9][a-z0-9.+-]*$/;

function normalizeImageMimeType(mimeType: string, redact?: (text: string) => string): string {
  const base = mimeType.toLowerCase().split(';')[0]?.trim() ?? '';
  const normalized = base === 'image/jpg' ? 'image/jpeg' : base;
  if (!SAFE_IMAGE_MIME.test(normalized)) return 'application/octet-stream';
  if (redact !== undefined && redact(normalized) !== normalized) return 'application/octet-stream';
  return normalized;
}

export function redactResult(result: McpToolResult, redact: (text: string) => string): McpToolResult {
  return {
    ...result,
    content: result.content.map((part) =>
      part.type === 'text'
        ? { type: 'text', text: redact(part.text) }
        : { type: 'image', data: part.data, mimeType: normalizeImageMimeType(part.mimeType, redact) },
    ),
  };
}

const FOLDED_NODES =
  'Lines that start with … stand for nodes not listed. They keep their ids, and action results report their changes; read them with run_code: a locator\'s allTextContents() or count(), or screen.tree().';

export function sessionScreen(): ScreenPresenter {
  return new ScreenPresenter({ fold: { more: FOLDED_NODES } });
}

export function firstScreenLine(
  screen: Pick<ScreenPresenter, 'unlisted'>,
  observation: ExecutorObservation,
  gateway: SessionGateway = 'mcp',
): string {
  const hints = sessionHints(gateway);
  const named = `Screen: ${screen.unlisted(observation)}`;
  if (observation.treeUnavailable === true) return `${named}; ${hints.callExample('screenshot')} shows it.`;
  return `${named}, not listed. Action results report changes against it; ${hints.callExample('observe')} lists its nodes.`;
}

const CATALOG_SENTENCE_MAX = 160;

export function toolJsonSchema(tool: ToolSet[string]): JSONSchema7 {
  const sdk = loadedAiSdk();
  const raw = sdk === undefined ? standardJsonSchema(tool.inputSchema) : sdk.asSchema(tool.inputSchema).jsonSchema;
  if (raw === undefined || isPromiseLike(raw)) return { type: 'object' };
  const { $schema: _draft, ...schema } = raw as JSONSchema7;
  return schema;
}

interface StandardToolSchema extends StandardSchemaV1 {
  readonly '~standard': StandardSchemaV1['~standard'] & {
    readonly jsonSchema?: { readonly input: (options: { readonly target: string }) => unknown };
  };
}

function standardSchemaOf(schema: unknown): StandardToolSchema | undefined {
  const props = (schema as Partial<StandardToolSchema> | undefined)?.['~standard'];
  return typeof props === 'object' && props !== null && typeof props.validate === 'function' ? (schema as StandardToolSchema) : undefined;
}

function standardJsonSchema(schema: unknown): unknown {
  return standardSchemaOf(schema)?.['~standard'].jsonSchema?.input({ target: 'draft-07' });
}

export function catalogLine(
  name: string,
  tool: ToolSet[string],
  readOnly: boolean,
  redact: (text: string) => string = (text) => text,
): string {
  return `- ${redact(toolSignature(name, tool))}: ${firstSentence(redact(toolDescription(name, tool)))}${readOnly ? ' [read-only]' : ''}`;
}

function formatSignature(name: string, schema: ReturnType<typeof toolJsonSchema>): string {
  const required = new Set(schema.required ?? []);
  const args = Object.keys(schema.properties ?? {}).map((key) => (required.has(key) ? key : `${key}?`));
  return args.length === 0 ? name : `${name} {${args.join(', ')}}`;
}

export function toolSignature(name: string, tool: ToolSet[string]): string {
  return formatSignature(name, toolJsonSchema(tool));
}

export function catalogTool(catalog: { readonly tools: ToolSet }, name: string): ToolSet[string] | undefined {
  return Object.hasOwn(catalog.tools, name) ? catalog.tools[name] : undefined;
}

export function unavailableSessionTool(
  target: string,
  catalog: { readonly tools: ToolSet },
  name: string,
  gateway: SessionGateway = 'mcp',
): ConfigurationError {
  if (GRAMMAR_TOOL_NAMES.has(name)) {
    return new ConfigurationError(
      'UNSUPPORTED_CAPABILITY',
      `tool "${name}" is not available in this session: the engine of target "${target}" declares no such action; ${sessionHints(gateway).toolsName} lists what it can do`,
    );
  }

  return new ConfigurationError('UNKNOWN_TOOL', `tool "${name}" is not available in this session; tools: ${Object.keys(catalog.tools).join(', ')}`);
}

export function toolContract(
  name: string,
  tool: ToolSet[string],
  readOnly: boolean,
  project: boolean,
  redact: (text: string) => string = (text) => text,
): ToolContract {
  const schema = toolJsonSchema(tool);
  return {
    name: redact(name),
    description: redact(toolDescription(name, tool)),
    signature: redact(formatSignature(name, schema)),
    readOnly,
    project,
    inputSchema: schema,
  };
}

export function describeToolDetail(name: string, tool: ToolSet[string], readOnly: boolean): string {
  return [
    `${name}${readOnly ? ' [read-only]' : ''}`,
    toolDescription(name, tool),
    '',
    'Arguments (JSON Schema):',
    JSON.stringify(toolJsonSchema(tool), null, 2),
  ].join('\n');
}

function toolDescription(name: string, tool: ToolSet[string]): string {
  return typeof tool.description === 'string' && tool.description !== '' ? tool.description : name;
}

const ABBREVIATIONS = /\b(?:e\.g|i\.e|etc|vs)\./gi;

function firstSentence(text: string): string {
  const flat = text.replaceAll(/\s+/g, ' ').trim();
  const guarded = flat.replaceAll(ABBREVIATIONS, (match) => match.replaceAll('.', '\u0000'));
  const end = guarded.search(/[.!?](?:\s|$)/);
  const sentence = (end === -1 ? guarded : guarded.slice(0, end + 1)).replaceAll('\u0000', '.');
  if (sentence.length <= CATALOG_SENTENCE_MAX) return sentence;
  const cut = sentence.lastIndexOf(' ', CATALOG_SENTENCE_MAX - 1);
  return `${sentence.slice(0, cut > 0 ? cut : CATALOG_SENTENCE_MAX - 1).replace(/[,;:]$/, '')}…`;
}

export async function invokeTool(
  name: string,
  tool: ToolSet[string],
  args: Record<string, unknown>,
  extra: McpToolCallExtra,
  gateway: SessionGateway = 'mcp',
): Promise<McpToolResult> {
  if (tool.execute === undefined) {
    throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `tool "${name}" has no execute function`);
  }
  const input = await validateArgs(name, tool, args, gateway);
  if (extra.signal.aborted) throw new InfrastructureError('CANCELLED', 'the tool call was cancelled');
  const options: ToolExecutionOptions<unknown> = {
    toolCallId: `${gateway}-${Date.now().toString(36)}`,
    messages: [],
    abortSignal: extra.signal,
    context: undefined,
  };
  return resultFromOutput(tool, await resolveOutput(await tool.execute(input, options)), input, options.toolCallId);
}

async function validateArgs(name: string, tool: ToolSet[string], args: Record<string, unknown>, gateway: SessionGateway): Promise<unknown> {
  const sdk = await loadAiSdkIfInstalled();
  const standard = standardSchemaOf(tool.inputSchema);
  if (sdk === undefined && standard !== undefined) {
    const result = await standard['~standard'].validate(args);
    if (result.issues === undefined) return result.value;
    throw invalidArgs(name, result.issues.map(describeIssue).join('; '), gateway);
  }
  const { asSchema } = sdk ?? (await loadAiSdk());
  const schema = asSchema(tool.inputSchema);
  if (schema.validate === undefined) return args;
  const result = await schema.validate(args);
  if (result.success) return result.value;
  throw invalidArgs(name, describeValidationError(result.error), gateway);
}

function invalidArgs(name: string, issues: string, gateway: SessionGateway): ConfigurationError {
  const hints = sessionHints(gateway);
  return new ConfigurationError(
    'INVALID_ARGUMENT',
    `call ${name}: ${issues}; ${hints.toolDetailExample(name)} shows its arguments`,
  );
}

function describeValidationError(error: Error): string {
  const issues = issuesOf(error) ?? issuesOf(error.cause);
  if (issues === undefined || issues.length === 0) return errorMessage(error);
  return issues
    .map((issue) => {
      const path = Array.isArray(issue.path) && issue.path.length > 0 ? `${issue.path.map(String).join('.')}: ` : '';
      return `${path}${typeof issue.message === 'string' ? issue.message : 'invalid'}`;
    })
    .join('; ');
}

function issuesOf(value: unknown): { path?: unknown; message?: unknown }[] | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const issues = (value as { issues?: unknown }).issues;
  return Array.isArray(issues) ? (issues as { path?: unknown; message?: unknown }[]) : undefined;
}

async function resolveOutput(value: unknown): Promise<unknown> {
  if (value !== null && typeof value === 'object' && Symbol.asyncIterator in value) {
    let last: unknown;
    for await (const part of value as AsyncIterable<unknown>) last = part;
    return last;
  }
  return value;
}

type ModelOutput = Awaited<ReturnType<NonNullable<Tool['toModelOutput']>>>;

export async function resultFromOutput(tool: ToolSet[string], output: unknown, input?: unknown, toolCallId = 'mcp'): Promise<McpToolResult> {
  if (tool.toModelOutput !== undefined) {
    const rendered = await tool.toModelOutput({ toolCallId, input, output });
    const content = contentFromModelOutput(rendered);
    if (content !== undefined) {
      return { content, ...(rendered.type === 'error-text' || rendered.type === 'error-json' ? { isError: true } : {}) };
    }
  }
  if (typeof output === 'string') return textResult(output);
  return textResult(output === undefined ? 'Done.' : JSON.stringify(output, null, 2));
}

function contentFromModelOutput(output: ModelOutput): McpContent[] | undefined {
  switch (output.type) {
    case 'text':
    case 'error-text':
      return [{ type: 'text', text: output.value }];
    case 'json':
    case 'error-json':
      return [{ type: 'text', text: JSON.stringify(output.value, null, 2) }];
    case 'content': {
      const parts: McpContent[] = [];
      for (const part of output.value) {
        if (part.type === 'text') {
          parts.push({ type: 'text', text: part.text });
        } else if (part.type === 'file' && part.data.type === 'data') {
          const data = typeof part.data.data === 'string' ? part.data.data : Buffer.from(new Uint8Array(part.data.data)).toString('base64');
          parts.push({ type: 'image', data, mimeType: part.mediaType });
        }
      }
      return parts.length === 0 ? undefined : parts;
    }
    default:
      return undefined;
  }
}

export function redacting(spec: McpToolSpec): McpToolSpec {
  return {
    ...spec,
    call: async (args, extra) => {
      let result: McpToolResult;
      try {
        result = await spec.call(args, extra);
      } catch (cause) {
        result = errorResult(cause);
      }
      return redactResult(result, redactError);
    },
  };
}
