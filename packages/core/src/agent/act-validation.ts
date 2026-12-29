import { ConfigurationError, TestError } from '../internal/errors.ts';
import { validateJsonValue } from '../internal/json-value.ts';
import { isReadonlyArray } from '../internal/objects.ts';
import { paramPointer, type ParamTemplate } from '../cache/template.ts';
import { isSecret, requireSecret, type SecretStore } from '../secrets.ts';
import { isUnique } from '../params.ts';
import type { ActOptions, AgentParams, JsonValue, Secret } from '../types.ts';
import { AgentError, isAgentErrorCode } from './error.ts';
import { BLOCKABLE_CODES, type StepVerdict } from './executor.ts';
import { readChecks } from '../cache/checks.ts';
import { isPlainObject } from '../internal/options.ts';

const MAX_SUMMARY_CHARS = 2_000;

const MAX_INSTRUCTION_BYTES = 8_192;

export const MAX_PARAMS_BYTES = 65_536;
const MAX_PARAMS_DEPTH = 32;

export function requireInstruction(instruction: unknown, api: string): asserts instruction is string {
  if (typeof instruction !== 'string' || instruction.trim() === '') {
    throw new TestError('INVALID_ARGUMENT', `${api} requires a non-empty instruction`);
  }
}

export function validateInstruction(instruction: string, api: string): string {
  requireInstruction(instruction, api);
  const normalized = instruction.normalize('NFC');
  const bytes = new TextEncoder().encode(normalized).byteLength;
  if (bytes > MAX_INSTRUCTION_BYTES) {
    throw new TestError(
      'INVALID_ARGUMENT',
      `${api} instruction is ${bytes} bytes; the maximum is ${MAX_INSTRUCTION_BYTES}`,
    );
  }
  return normalized;
}

const ACT_OPTION_KEYS: ReadonlySet<string> = new Set(['params', 'timeout', 'maxSteps', 'maxModelCalls', 'agent', 'tools', 'onAction', 'onBeforeAction']);

export function validateActOptions(options: ActOptions | undefined): void {
  if (options === undefined) return;
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new TestError('INVALID_ARGUMENT', 'agent.act options must be a plain object');
  }
  const loose = options as { readonly schema?: unknown; readonly vision?: unknown };
  if (loose.schema !== undefined) {
    throw new ConfigurationError(
      'UNSUPPORTED_CAPABILITY',
      'agent.act takes no schema option: use agent.extract for structured output',
    );
  }
  if (loose.vision !== undefined) {
    throw new ConfigurationError(
      'UNSUPPORTED_CAPABILITY',
      'agent.act takes no vision option: the model works from the tree and asks for a screenshot itself when the tree lacks what it needs; vision is a judgment option (assert, waitFor, extract)',
    );
  }
  const onBeforeAction: unknown = options.onBeforeAction;
  if (onBeforeAction !== undefined && typeof onBeforeAction !== 'function') {
    throw new TestError('INVALID_ARGUMENT', 'agent.act options.onBeforeAction must be a function');
  }
  const onAction: unknown = options.onAction;
  if (onAction !== undefined && typeof onAction !== 'function') {
    throw new TestError('INVALID_ARGUMENT', 'agent.act options.onAction must be a function');
  }
  const unknown = Object.keys(options).filter((key) => !ACT_OPTION_KEYS.has(key));
  if (unknown.length > 0) {
    const listed = unknown.map((key) => JSON.stringify(key)).join(', ');
    throw new TestError(
      'INVALID_ARGUMENT',
      `agent.act options has no ${unknown.length === 1 ? 'key' : 'keys'} ${listed}; the values an instruction refers to go under params: act(instruction, { params: { ${unknown.join(', ')} } })`,
    );
  }
}

export function validateParams(params: AgentParams | undefined, api: string, store?: SecretStore): {
  projected: Readonly<Record<string, JsonValue>> | undefined;
  secrets: ReadonlyMap<string, Secret>;
  templates: readonly ParamTemplate[];
} {
  if (params === undefined) return { projected: undefined, secrets: new Map(), templates: [] };
  if (typeof params !== 'object' || params === null || Array.isArray(params)) {
    throw new TestError('INVALID_ARGUMENT', `${api} params must be a plain object`);
  }
  const found: FoundParams = { secrets: new Map(), secretOccurrences: [], templates: [], minBytes: 0 };
  const projectedRaw = projectParams(params, '', found, new Set(), api);
  validateJsonValue(projectedRaw, `${api} params`, { maxDepth: MAX_PARAMS_DEPTH });
  const canonical = JSON.stringify(projectedRaw);
  const bytes = new TextEncoder().encode(canonical).byteLength;
  if (bytes > MAX_PARAMS_BYTES) {
    throw new TestError(
      'INVALID_ARGUMENT',
      `${api} params are ${bytes} canonical bytes; the maximum is ${MAX_PARAMS_BYTES}`,
    );
  }
  if (store !== undefined) {
    for (const secret of found.secretOccurrences) requireSecret(secret, store);
  }
  return {
    // oxlint-disable-next-line e2e/no-unchecked-json -- canonical is this function's own JSON.stringify of a plain object validateJsonValue just checked
    projected: JSON.parse(canonical) as Readonly<Record<string, JsonValue>>,
    secrets: found.secrets,
    templates: found.templates,
  };
}

export function redactParams(
  params: Readonly<Record<string, JsonValue>>,
  templates: readonly ParamTemplate[],
  redact: (text: string) => string,
  api: string,
): { params: Readonly<Record<string, JsonValue>>; templates: readonly ParamTemplate[] } {
  const pointers = new Map<string, string>();
  const redacted = redactJson(params, redact, { from: '', to: '' }, pointers, api) as Readonly<Record<string, JsonValue>>;
  return {
    params: redacted,
    templates: templates.map((template) => ({
      pointer: pointers.get(template.pointer) ?? template.pointer,
      value: redact(template.value),
    })),
  };
}

function redactJson(
  value: JsonValue,
  redact: (text: string) => string,
  at: { readonly from: string; readonly to: string },
  pointers: Map<string, string>,
  api: string,
): JsonValue {
  pointers.set(at.from, at.to);
  if (typeof value === 'string') return redact(value);
  if (isReadonlyArray(value)) {
    return value.map((entry, index) =>
      redactJson(entry, redact, { from: paramPointer(at.from, index), to: paramPointer(at.to, index) }, pointers, api),
    );
  }
  if (typeof value !== 'object' || value === null) return value;
  const out: Record<string, JsonValue> = {};
  for (const [key, entry] of Object.entries(value)) {
    const clean = redact(key);
    if (Object.hasOwn(out, clean)) {
      throw new TestError(
        'INVALID_ARGUMENT',
        `${api} params has two keys that read ${JSON.stringify(clean)} once secret values are redacted; a key cannot be told apart by a secret`,
      );
    }
    Object.defineProperty(out, clean, {
      value: redactJson(entry, redact, { from: paramPointer(at.from, key), to: paramPointer(at.to, clean) }, pointers, api),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

interface FoundParams {
  readonly secrets: Map<string, Secret>;
  readonly secretOccurrences: Secret[];
  readonly templates: ParamTemplate[];
  minBytes: number;
}

function minJsonBytes(value: unknown): number {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') return 0;
  if (typeof value === 'string') return value.length + 2;
  if (isUnique(value)) return value.value.length + 2;
  if (isSecret(value)) return value.name.length + value.purpose.length + 40;
  if (typeof value !== 'object' || value === null) return 1;
  return Array.isArray(value) ? 1 + Math.max(1, value.length) : 2;
}

function projectParams(value: unknown, pointer: string, found: FoundParams, ancestors: Set<unknown>, api: string, keyBytes = 0): unknown {
  const bytes = minJsonBytes(value);
  if (bytes > 0) {
    found.minBytes += bytes + keyBytes;
    if (found.minBytes > MAX_PARAMS_BYTES) {
      throw new TestError('INVALID_ARGUMENT', `${api} params exceed ${MAX_PARAMS_BYTES} canonical bytes`);
    }
  }
  if (isSecret(value)) {
    found.secretOccurrences.push(value);
    found.secrets.set(value.name, value);
    return { kind: 'secret', name: value.name, purpose: value.purpose };
  }
  if (isUnique(value)) {
    found.templates.push({ pointer, value: value.value });
    return value.value;
  }
  if (typeof value !== 'object' || value === null) return value;
  if (ancestors.has(value)) {
    throw new TestError('INVALID_ARGUMENT', `${api} params contains a cycle`);
  }
  ancestors.add(value);
  const projected = Array.isArray(value)
    ? value.map((entry, index) => projectParams(entry, paramPointer(pointer, index), found, ancestors, api))
    : Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, projectParams(entry, paramPointer(pointer, key), found, ancestors, api, key.length + 3)]),
    );
  ancestors.delete(value);
  return projected;
}

export function validateVerdict(verdict: unknown, executorName: string, redact: (text: string) => string): StepVerdict {
  const invalid = (issue: string): never => {
    throw new AgentError(
      'MODEL_OUTPUT_INVALID',
      `executor "${executorName}" returned an invalid verdict: ${issue}`,
    );
  };
  if (typeof verdict !== 'object' || verdict === null) return invalid('not an object');
  const candidate = verdict as Record<string, unknown>;
  const status = candidate['status'];
  if (status !== 'passed' && status !== 'failed' && status !== 'blocked') {
    return invalid(`status must be passed, failed, or blocked, got ${JSON.stringify(status)}`);
  }
  const summary = candidate['summary'];
  if (typeof summary !== 'string' || summary.trim() === '') {
    return invalid('summary must be a non-empty string');
  }
  const errorCode = candidate['errorCode'];
  const code =
    errorCode === undefined || isAgentErrorCode(errorCode)
      ? errorCode
      : invalid(`unknown errorCode ${JSON.stringify(errorCode)}`);
  if (status === 'passed' && code !== undefined) {
    return invalid('a passed verdict cannot carry an errorCode');
  }
  if (status === 'blocked' && (code === undefined || !BLOCKABLE_CODES.has(code))) {
    return invalid(
      `blocked requires a blockable errorCode (one of ${[...BLOCKABLE_CODES].join(', ')})`,
    );
  }
  const verify = status === 'passed' ? readChecks(redactChecks(candidate['verify'], redact)) : undefined;
  return {
    status,
    summary: redact(summary.trim()).slice(0, MAX_SUMMARY_CHARS),
    ...(code === undefined ? {} : { errorCode: code }),
    ...(verify === undefined ? {} : { verify }),
  };
}

function redactChecks(value: unknown, redact: (text: string) => string): unknown {
  if (!Array.isArray(value)) return undefined;
  return Array.from(value as unknown[], (check) => {
    if (!isPlainObject(check)) return check;
    const out: Record<string, unknown> = {};
    for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(check))) {
      if (!('value' in descriptor)) return undefined;
      const field: unknown = descriptor.value;
      Object.defineProperty(out, key, { value: typeof field === 'string' ? redact(field) : field, enumerable: true, writable: true, configurable: true });
    }
    return out;
  });
}
