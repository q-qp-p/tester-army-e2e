import { readChecks } from './checks.ts';
import { withinParts } from '../agent/container-label.ts';
import { hasWord } from '../agent/reading.ts';
import type { RedactedNode } from '../agent/observation.ts';
import { isReadonlyArray } from '../internal/objects.ts';
import { normalizeText } from '../internal/text.ts';
import type { JsonValue } from '../types.ts';
import { each, MAX_TRACE_INPUT_CHARS, type ActionTrace } from './trace.ts';

export interface ParamTemplate {
  readonly pointer: string;
  readonly value: string;
}

export function paramPointer(parent: string, key: string | number): string {
  return `${parent}/${typeof key === 'number' ? key : key.replaceAll('~', '~0').replaceAll('/', '~1')}`;
}

const PLACEHOLDER_PREFIX = '{{param:';
const PLACEHOLDER = /\{\{param:(.*?)\}\}/gsu;

type Encoding = 'uri' | 'form' | 'slug' | 'flat';

const ENCODERS: Readonly<Record<Encoding, (value: string) => string>> = {
  uri: (value) => encodeURIComponent(value),
  form: (value) => new URLSearchParams([['v', value]]).toString().slice(2),
  slug: (value) =>
    value
      .toLowerCase()
      .replaceAll(/[^\p{L}\p{N}]+/gu, '-')
      .replaceAll(/^-+|-+$/g, ''),
  flat: normalizeText,
};

function encode(encoding: Encoding, value: string): string | undefined {
  try {
    return ENCODERS[encoding](value);
  } catch {
    return undefined;
  }
}

function placeholder(pointer: string, encoding?: Encoding): string {
  return `${PLACEHOLDER_PREFIX}${spellPointer(pointer)}${encoding === undefined ? '' : `|${encoding}`}}}`;
}

function spellPointer(pointer: string): string {
  return pointer.replaceAll('|', '~2').replaceAll(/\}(?=\}|$)/gu, '~3');
}

function readPointer(spelled: string): string {
  return spelled.replaceAll('~2', '|').replaceAll('~3', '}');
}

function parsePlaceholder(inner: string): { readonly pointer: string; readonly encoding: Encoding | undefined } | undefined {
  const bar = inner.lastIndexOf('|');
  if (bar === -1) return { pointer: readPointer(inner), encoding: undefined };
  const encoding = inner.slice(bar + 1);
  return Object.hasOwn(ENCODERS, encoding) ? { pointer: readPointer(inner.slice(0, bar)), encoding: encoding as Encoding } : undefined;
}

interface Spelling {
  readonly text: string;
  readonly placeholder: string;
  readonly pointer: string;
}

function spellings(templates: readonly ParamTemplate[]): readonly Spelling[] {
  const out: Spelling[] = [];
  for (const template of templates) {
    const seen = new Set<string>([template.value]);
    out.push({ text: template.value, placeholder: placeholder(template.pointer), pointer: template.pointer });
    for (const encoding of Object.keys(ENCODERS) as Encoding[]) {
      const text = encode(encoding, template.value);
      if (text === undefined || text === '' || seen.has(text)) continue;
      seen.add(text);
      out.push({ text, placeholder: placeholder(template.pointer, encoding), pointer: template.pointer });
    }
  }
  return out.toSorted((a, b) => b.text.length - a.text.length || a.pointer.localeCompare(b.pointer) || a.placeholder.localeCompare(b.placeholder));
}

export function templateParams(
  params: Readonly<Record<string, JsonValue>> | undefined,
  templates: readonly ParamTemplate[],
): Readonly<Record<string, JsonValue>> {
  const pointers = new Set(templates.map((template) => template.pointer));
  const walk = (value: JsonValue, pointer: string): JsonValue => {
    if (pointers.has(pointer)) return placeholder(`fill:${pointer}`);
    if (value === null || typeof value !== 'object') return value;
    if (isReadonlyArray(value)) return value.map((item, index) => walk(item, paramPointer(pointer, index)));
    return walkObject(value, pointer);
  };
  const walkObject = (value: Readonly<Record<string, JsonValue>>, pointer: string): Readonly<Record<string, JsonValue>> =>
    Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walk(item, paramPointer(pointer, key))]));
  return walkObject(params ?? {}, '');
}

function spellingsDistinct(templates: readonly ParamTemplate[]): boolean {
  const owners = new Map<string, string>();
  for (const spelling of spellings(templates)) {
    const owner = owners.get(spelling.text);
    if (owner !== undefined && owner !== spelling.pointer) return false;
    owners.set(spelling.text, spelling.pointer);
  }
  return true;
}

function literalLeaves(params: Readonly<Record<string, JsonValue>> | undefined, templates: readonly ParamTemplate[]): ParamTemplate[] {
  const pointers = new Set(templates.map((template) => template.pointer));
  const out: ParamTemplate[] = [];
  const walk = (value: JsonValue, pointer: string): void => {
    if (pointers.has(pointer)) return;
    if (value === null) return;
    if (typeof value !== 'object') {
      out.push({ pointer, value: String(value) });
    } else if (isReadonlyArray(value)) {
      value.forEach((item, index) => walk(item, paramPointer(pointer, index)));
    } else {
      for (const [key, item] of Object.entries(value)) walk(item, paramPointer(pointer, key));
    }
  };
  walk(params ?? {}, '');
  return out;
}

export function templatesCollide(params: Readonly<Record<string, JsonValue>> | undefined, templates: readonly ParamTemplate[]): boolean {
  if (templates.length === 0) return false;
  if (!spellingsDistinct(templates)) return true;
  const marked = spellings(templates);
  const literal = spellings(literalLeaves(params, templates));
  return literal.some((plain) => marked.some((slot) => plain.text.includes(slot.text)));
}

type Segment = { readonly literal: boolean; readonly text: string };

function templateSegments(text: string, forms: readonly Spelling[]): Segment[] {
  let segments: Segment[] = [{ literal: true, text }];
  for (const spelling of forms) {
    const next: Segment[] = [];
    for (const segment of segments) {
      if (!segment.literal || !segment.text.includes(spelling.text)) {
        next.push(segment);
        continue;
      }
      const parts = segment.text.split(spelling.text);
      parts.forEach((part, index) => {
        if (part !== '') next.push({ literal: true, text: part });
        if (index < parts.length - 1) next.push({ literal: false, text: spelling.placeholder });
      });
    }
    segments = next;
  }
  return segments;
}

export function templateText(text: string, templates: readonly ParamTemplate[]): string {
  return templateSegments(text, spellings(templates)).map((segment) => segment.text).join('');
}

export function expandText(text: string, values: ReadonlyMap<string, string>): string | undefined {
  let missing = false;
  const expanded = text.replace(PLACEHOLDER, (_match, inner: string) => {
    const parsed = parsePlaceholder(inner);
    const value = parsed === undefined ? undefined : values.get(parsed.pointer);
    if (parsed === undefined || value === undefined) {
      missing = true;
      return '';
    }
    const filled = parsed.encoding === undefined ? value : encode(parsed.encoding, value);
    if (filled === undefined) {
      missing = true;
      return '';
    }
    return filled;
  });
  return missing ? undefined : expanded;
}

interface StepInputs {
  readonly templates: readonly ParamTemplate[];
  readonly instruction: string;
  readonly params: Readonly<Record<string, JsonValue>> | undefined;
}

type BindingResult = { trace: ActionTrace; detail?: never } | { trace?: never; detail: string };

function bindingFailure(trace: ActionTrace, { templates, params, instruction }: StepInputs): string | undefined {
  const missing = 'Fill each unique() input by reference with type_param.';
  if (templates.length === 0) {
    return trace.actions.some((action) => action.name === 'type' && typeof action.value !== 'string') ? missing : undefined;
  }
  if (templatesCollide(params, templates)) return 'A unique() input overlaps another parameter. Use distinct values.';

  const inputs = new Set(templates.map(({ pointer }) => pointer));
  const used = new Set<string>();
  const literals = new Set(literalLeaves(params, templates).map(({ value }) => value));
  const prose = instruction.replaceAll(/\{[^{}]*\}/gu, ' ').toLowerCase();
  const namedInStep = (text: string) => text !== '' && (literals.has(text) || hasWord(prose, text.toLowerCase()));
  const marked = spellings(templates).map(({ text }) => text.toLowerCase());
  for (const action of trace.actions) {
    if (action.name !== 'type' && action.name !== 'typeSecret' && action.name !== 'select' && action.name !== 'tap') return 'Split this step into simple forms. Only fills, fixed selections and a final button tap can replay with unique().';
    const { target } = action;
    if (target.position !== undefined || target.twinsWithoutTestId) return 'The field needs a distinct label or test ID.';
    if (target.within !== undefined && !withinParts(target.within).some(namedInStep)) return 'Name the form or group in the instruction or a plain parameter.';
    const { role: _role, ...identity } = target;
    const texts = Object.values(identity).filter((field) => typeof field === 'string').flatMap(withinParts);
    if (texts.some((field) => marked.some((text) => field.toLowerCase().includes(text)))) return 'A unique() input appears in a target. Use a plain parameter for targets.';
    if (action.name === 'type') {
      if (typeof action.value === 'string') {
        if (!literals.has(action.value)) return 'A literal fill needs a plain parameter. Use type_param for unique() inputs.';
      } else {
        if (!inputs.has(action.value.param)) return missing;
        used.add(action.value.param);
      }
    }
    if (action.name === 'select' && !namedInStep(action.value)) return 'Name the fixed option in the instruction or a plain parameter.';
    if (action.name === 'tap' && (action !== trace.actions.at(-1) || target.role !== 'button' || !namedInStep(target.actionLabel ?? target.name ?? ''))) return 'Use one final submit button and name it in the instruction or a plain parameter.';
  }
  return inputs.size === used.size ? undefined : missing;
}

function inputMatcher(templates: readonly ParamTemplate[]): (text: string | undefined) => boolean {
  const fold = (text: string) => text.normalize('NFC').toLowerCase();
  const variants = spellings(templates).map(({ text }) => fold(text));
  return (text) => {
    if (text === undefined) return false;
    const literal = fold(text);
    return variants.some((form) => literal.includes(form));
  };
}

function mapResult(trace: ActionTrace, map: (text: string) => string | undefined): ActionTrace | undefined {
  const mapPath = (path: string) => {
    const mapped = path === trace.startPath ? path : map(path);
    return mapped === undefined || mapped.length > MAX_TRACE_INPUT_CHARS ? undefined : mapped;
  };
  const endPath = trace.endPath === undefined ? undefined : mapPath(trace.endPath);
  if (trace.endPath !== undefined && endPath === undefined) return undefined;
  const actions = each(trace.actions, (action) => {
    if (action.onPath === undefined) return action;
    const onPath = mapPath(action.onPath);
    return onPath === undefined ? undefined : { ...action, onPath };
  });
  const verify = each(trace.verify, (check) => {
    const mapped = { ...check };
    for (const field of ['testId', 'name', 'text', 'withinTestId', 'withinLabel', 'beforeLabel', 'expected'] as const) {
      const value = check[field];
      if (value === undefined) continue;
      const next = map(value);
      if (next === undefined) return undefined;
      mapped[field] = next;
    }
    return mapped;
  });
  if (!actions || !verify || !readChecks(verify)) return undefined;
  return { ...trace, actions, verify, ...(endPath === undefined ? {} : { endPath }) };
}

export function templateTrace(trace: ActionTrace, inputs: StepInputs, start: ReadonlyMap<string, RedactedNode>): BindingResult {
  const detail = bindingFailure(trace, inputs);
  if (detail !== undefined) return { detail };
  if (JSON.stringify(trace).includes(PLACEHOLDER_PREFIX)) return { detail: 'The recording contains a reserved placeholder.' };
  const { templates, instruction } = inputs;
  if (templates.length === 0) return { trace };
  const echoes = templates.filter((template) => {
    const matches = inputMatcher([template]);
    if (matches(instruction) || matches(trace.startPath)) return false;
    for (const node of start.values()) {
      if ([node.name, node.text, node.value, node.testId, node.attributes?.['placeholder']].some(matches)) return false;
    }
    return true;
  });
  const allowed = spellings(echoes);
  const mentionsInput = inputMatcher(templates);
  const result = mapResult(trace, (text) => {
    const segments = templateSegments(text, allowed);
    if (segments.some((segment) => segment.literal && mentionsInput(segment.text))) return undefined;
    return segments.map((segment) => segment.text).join('');
  });
  return result === undefined ? { detail: 'The confirmation is ambiguous or exceeds the recording limits.' } : { trace: result };
}

export function expandTrace(trace: ActionTrace, inputs: StepInputs): BindingResult {
  const detail = bindingFailure(trace, inputs);
  if (detail !== undefined) return { detail };
  const invalid = { detail: 'The recorded confirmation cannot be bound to the current inputs.' };
  if (inputs.templates.length === 0) return JSON.stringify(trace).includes(PLACEHOLDER_PREFIX) ? invalid : { trace };
  const values = new Map(inputs.templates.map(({ pointer, value }) => [pointer, value]));
  const result = mapResult(trace, (text) => expandText(text, values));
  return result === undefined || JSON.stringify(result).includes(PLACEHOLDER_PREFIX) ? invalid : { trace: result };
}
