import { isDeepStrictEqual } from 'node:util';
import { readChecks, unprovenResult } from './checks.ts';
import { isKeyModifier, KEY_MODIFIERS, type KeyModifier } from '../engine/contract.ts';
import type { ScrollDirection } from '../types.ts';
import { VIEWPORT_LIMITS } from '../internal/geometry.ts';
import { readBoundedText, readRecordedModel } from './trace-fields.ts';
import { storableInput } from './tool-call.ts';
import {
  DESCRIPTOR_FIELDS,
  each,
  isNodeActionName,
  isTapActionName,
  KEY_CONTEXT_FIELDS,
  MAX_TRACE_ACTIONS,
  MAX_TRACE_DESCRIPTOR_CHARS,
  MAX_TRACE_INPUT_CHARS,
  MAX_TRACE_SUMMARY_CHARS,
  MAX_TRACE_UPLOAD_PATHS,
  oneOf,
  TRACE_SCHEMA_VERSION,
  type ActionTrace,
  type DerivedReason,
  type RecordedAction,
  type TraceEntry,
  type TracePointEnd,
  type TracePosition,
  type TraceTargetDescriptor,
  type TraceViewport,
} from './trace.ts';

const SHA256_HEX = /^[a-f0-9]{64}$/u;

const MAX_TRACE_POSITION_OF = 1000;

const isScrollDirection = oneOf(['up', 'down', 'left', 'right'] as const satisfies readonly ScrollDirection[]);

const isDerivedReason = oneOf(['pixels', 'whole-node', 'minted-token'] as const satisfies readonly DerivedReason[]);

function readKeyContext(document: unknown): ActionTrace['keyedBy'] {
  if (typeof document === 'string' && document.length === KEY_CONTEXT_FIELDS.length * 8 && /^[a-f0-9]+$/u.test(document)) return document;
  const raw = readObject(document);
  if (raw === undefined) return undefined;
  const read: Record<string, string> = {};
  for (const field of KEY_CONTEXT_FIELDS) {
    const value = readBoundedText(raw[field], MAX_TRACE_DESCRIPTOR_CHARS);
    if (value === undefined) return undefined;
    read[field] = value;
  }
  return read as ActionTrace['keyedBy'];
}

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

export function readTraceEntry(document: unknown, invalidField?: (path: string) => void): TraceEntry | undefined {
  const invalid = (path: string): undefined => {
    invalidField?.(path);
    return undefined;
  };
  const raw = readObject(document);
  if (raw === undefined) return invalid('recording');
  if (raw['schemaVersion'] !== TRACE_SCHEMA_VERSION) return invalid('format');
  const createdAt = raw['createdAt'];
  if (typeof createdAt !== 'string' || !ISO_INSTANT.test(createdAt)) return invalid('metadata.recordedAt');
  const payload = readActionTrace(raw['payload'], invalid);
  if (payload === undefined) return undefined;
  return { schemaVersion: TRACE_SCHEMA_VERSION, createdAt, payload };
}

function readActionTrace(document: unknown, invalid: (path: string) => undefined): ActionTrace | undefined {
  const raw = readObject(document);
  if (raw === undefined) return invalid('payload');

  const executorRaw = raw['executor'];
  if (typeof executorRaw !== 'object' || executorRaw === null) return invalid('executor');
  const executorName = (executorRaw as Record<string, unknown>)['name'];
  const executorVersion = (executorRaw as Record<string, unknown>)['version'];
  if (typeof executorName !== 'string' || executorName === '') return invalid('executor.name');
  if (executorVersion !== undefined && typeof executorVersion !== 'string') return invalid('executor.version');

  const recordedFor = readOptional(raw, 'recordedFor', readProvenance);
  if (recordedFor === undefined) return invalid('provenance (test, target, actor, metadata.call, or metadata.repeat)');

  const recordedBy = readRecordedModel(raw['recordedBy'], MAX_TRACE_DESCRIPTOR_CHARS);

  const summary = readBoundedText(raw['summary'], MAX_TRACE_SUMMARY_CHARS);
  if (summary === undefined) return invalid('summary');

  const startPath = readOptional(raw, 'startPath', readInputText);
  const endPath = readOptional(raw, 'endPath', readInputText);

  const truncated = readOptional(raw, 'truncated', accept((value): value is boolean => typeof value === 'boolean'));
  if (startPath === undefined) return invalid('startPath');
  if (endPath === undefined) return invalid('endPath');
  if (truncated === undefined) return invalid('truncated');
  const assertionDigest = raw['assertionDigest'];
  const assertion = assertionDigest !== undefined;
  if (assertion && !isDigest(assertionDigest)) return invalid('metadata.evidence');
  if (assertion && raw['truncated'] !== undefined) return invalid('truncated');
  const actionsRaw = raw['actions'];
  if (!Array.isArray(actionsRaw) || (actionsRaw.length === 0) !== assertion || actionsRaw.length > MAX_TRACE_ACTIONS) {
    return invalid('steps');
  }
  const actions: RecordedAction[] = [];
  for (const [index, item] of actionsRaw.entries()) {
    const field = `steps[${index}]`;
    const rawAction = readObject(item);
    if (!rawAction) return invalid(field);
    const action = readRecordedAction(rawAction);
    if (action === undefined) return invalid(field);
    const tool = action.name === 'tool' || action.name === 'callTool';
    const alert = readOptional(rawAction, 'alertDigest', accept(isDigest));
    if (!alert || (alert.alertDigest && tool)) return invalid(`${field}.alertDigest`);
    const path = readOptional(rawAction, 'onPath', readInputText);
    if (!path || (path.onPath !== undefined && tool)) return invalid(`${field}.onPath`);
    const normalized = { ...action, ...path, ...alert };
    if (!isDeepStrictEqual(rawAction, normalized)) return invalid(field);
    actions.push(normalized);
  }
  const last = actions.at(-1);
  const prefix = truncated.truncated || last?.name === 'tool';
  const checks = raw['verify'];
  const verify = prefix && Array.isArray(checks) && !checks.length ? [] : readChecks(checks, (problem) => invalid(`verify${problem}`));
  if (!verify) return undefined;
  const unproven = assertion || prefix ? undefined : unprovenResult(verify, actions);
  if (unproven !== undefined) return invalid(`verify: ${unproven}`);
  if (assertion && verify.some(({ check }) => check !== 'exact' && check !== 'checked' && check !== 'unchecked')) {
    return invalid('verify: an assertion recording takes only exact, checked and unchecked');
  }
  const keyedBy = readKeyContext(raw['keyedBy']);

  return {
    actions,
    executor: {
      name: executorName,
      ...(executorVersion === undefined ? {} : { version: executorVersion }),
    },
    ...recordedFor,
    ...(recordedBy === undefined ? {} : { recordedBy }),
    summary,
    ...startPath,
    ...endPath,
    ...(assertion ? { assertionDigest } : {}),
    verify,
    ...truncated,
    ...(keyedBy === undefined ? {} : { keyedBy }),
  };
}

function readModifiers(document: unknown): readonly KeyModifier[] | undefined {
  if (!Array.isArray(document) || document.length === 0 || document.length > KEY_MODIFIERS.length) return undefined;
  const modifiers: KeyModifier[] = [];
  for (const value of document) {
    if (!isKeyModifier(value) || modifiers.includes(value)) return undefined;
    modifiers.push(value);
  }
  return modifiers;
}

function readFill(value: unknown): string | { readonly param: string } | undefined {
  const reference = readObject(value);
  if (reference === undefined) return readTypedValue(value);
  const param = readInputText(reference['param']);
  return param?.startsWith('/') && Object.keys(reference).length === 1 ? { param } : undefined;
}

function readRecordedAction(raw: Record<string, unknown>): RecordedAction | undefined {
  const summary = readBoundedText(raw['summary'], MAX_TRACE_SUMMARY_CHARS);
  if (summary === undefined) return undefined;

  const name = raw['name'];
  if (isNodeActionName(name)) {
    const target = readDescriptor(raw['target']);
    if (target === undefined) return undefined;
    if (raw['modifiers'] === undefined) return { name, summary, target };
    const modifiers = isTapActionName(name) ? readModifiers(raw['modifiers']) : undefined;
    return modifiers === undefined ? undefined : { name, summary, target, modifiers };
  }
  switch (name) {
    case 'type': {
      const target = readDescriptor(raw['target']);
      const value = readFill(raw['value']);
      if (target === undefined || value === undefined) return undefined;
      return { name, summary, target, value };
    }
    case 'typeSecret': {
      const target = readDescriptor(raw['target']);
      const secret = readBoundedText(raw['secret'], MAX_TRACE_DESCRIPTOR_CHARS);
      if (target === undefined || secret === undefined) return undefined;
      return { name: 'typeSecret', summary, target, secret };
    }
    case 'press': {
      const target = readDescriptor(raw['target']);
      const key = readKey(raw['key'], 64);
      if (target === undefined || key === undefined) return undefined;
      return { name: 'press', summary, target, key };
    }
    case 'select': {
      const target = readDescriptor(raw['target']);
      const value = readInputText(raw['value']);
      if (target === undefined || value === undefined) return undefined;
      return { name: 'select', summary, target, value };
    }
    case 'check': {
      const target = readDescriptor(raw['target']);
      const checked = raw['checked'];
      if (target === undefined || typeof checked !== 'boolean') return undefined;
      return { name: 'check', summary, target, checked };
    }
    case 'upload': {
      const target = readDescriptor(raw['target']);
      const paths = readInputPaths(raw['paths']);
      if (target === undefined || paths === undefined) return undefined;
      return { name: 'upload', summary, target, paths };
    }
    case 'drag': {
      const target = readDescriptor(raw['target']);
      const destination = readDescriptor(raw['destination']);
      if (target === undefined || destination === undefined) return undefined;
      return { name: 'drag', summary, target, destination };
    }
    case 'scroll':
    case 'scrollUntil':
      return readScrollAction(raw, name, summary);
    case 'navigate': {
      const url = readInputText(raw['url']);
      return url === undefined ? undefined : { name: 'navigate', summary, url };
    }
    case 'tapAt':
    case 'hoverAt': {
      const end = readPointEnd(raw);
      const viewport = readViewport(raw['viewport']);
      if (end === undefined || viewport === undefined) return undefined;
      return { name, summary, point: end.point, viewport, ...(end.within === undefined ? {} : { within: end.within }) };
    }
    case 'dragAt':
    case 'swipeAt': {
      const from = readPointEnd(raw['from']);
      const to = readPointEnd(raw['to']);
      const viewport = readViewport(raw['viewport']);
      if (from === undefined || to === undefined || viewport === undefined) return undefined;
      return { name, summary, from, to, viewport };
    }
    case 'back':
      return { name: 'back', summary };
    case 'resize': {
      const size = readViewport(raw['size']);
      const fits = (side: number) => side >= VIEWPORT_LIMITS.min && side <= VIEWPORT_LIMITS.max;
      return size === undefined || !fits(size.width) || !fits(size.height) ? undefined : { name: 'resize', summary, size };
    }
    case 'switchTab':
    case 'closeTab': {
      const tab = raw['tab'];
      return isIndex(tab) ? { name, summary, tab } : undefined;
    }
    case 'typeText': {
      const value = readTypedValue(raw['value']);
      if (value === undefined || typeof raw['replace'] !== 'boolean') return undefined;
      return { name: 'typeText', summary, value, replace: raw['replace'] };
    }
    case 'pressKey': {
      const key = readKey(raw['key'], 64);
      return key === undefined ? undefined : { name: 'pressKey', summary, key };
    }
    case 'dismissKeyboard':
      return { name: 'dismissKeyboard', summary };
    case 'tool': {
      const derived = readOptional(raw, 'derived', accept(isDerivedReason));
      return derived === undefined ? undefined : { name: 'tool', summary, ...derived };
    }
    case 'callTool': {
      const tool = readBoundedText(raw['tool'], MAX_TRACE_DESCRIPTOR_CHARS);
      const input = storableInput(raw['input']);
      const outputDigest = raw['outputDigest'];
      if (tool === undefined || input === undefined || typeof outputDigest !== 'string' || !SHA256_HEX.test(outputDigest)) return undefined;
      return { name: 'callTool', summary, tool, input, outputDigest };
    }
    default:
      return undefined;
  }
}

function readScrollAction(raw: Record<string, unknown>, name: 'scroll' | 'scrollUntil', summary: string): RecordedAction | undefined {
  const direction = raw['direction'];
  const target = readOptional(raw, 'target', readDescriptor);
  const spans = readOptional(raw, 'spans', accept(isFraction));
  if (!isScrollDirection(direction) || target === undefined || spans === undefined) return undefined;
  if (name === 'scrollUntil') {
    const text = readInputText(raw['text']);
    return text === undefined ? undefined : { name, summary, text, direction, ...target, ...spans };
  }
  const times = readOptional(raw, 'times', accept((value): value is number => isIndex(value) && value >= 2));
  return times === undefined ? undefined : { name, summary, direction, ...target, ...times, ...spans };
}

function readPointEnd(document: unknown): TracePointEnd | undefined {
  const raw = readObject(document);
  const point = readObject(raw?.['point']);
  const x = point?.['x'];
  const y = point?.['y'];
  if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) return undefined;
  if (raw?.['within'] === undefined) return { point: { x, y } };
  const within = readObject(raw['within']);
  const target = within === undefined ? undefined : readDescriptor(within['target']);
  const fx = within?.['fx'];
  const fy = within?.['fy'];
  if (target === undefined || !isFraction(fx) || !isFraction(fy)) return undefined;
  return { point: { x, y }, within: { target, fx, fy } };
}

function readViewport(document: unknown): TraceViewport | undefined {
  const raw = readObject(document);
  const width = raw?.['width'];
  const height = raw?.['height'];
  if (!Number.isInteger(width) || !Number.isInteger(height) || (width as number) <= 0 || (height as number) <= 0) {
    return undefined;
  }
  return { width: width as number, height: height as number };
}

function isFraction(value: unknown): value is number {
  return typeof value === 'number' && value >= 0 && value <= 1;
}

function isIndex(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function accept<T>(passes: (value: unknown) => value is T): (value: unknown) => T | undefined {
  return (value) => (passes(value) ? value : undefined);
}

function readOptional<Key extends string, T>(
  raw: Record<string, unknown>,
  key: Key,
  read: (value: unknown) => T | undefined,
): { readonly [Field in Key]?: T } | undefined {
  const field = raw[key];
  if (field === undefined) return {};
  const value = read(field);
  return value === undefined ? undefined : ({ [key]: value } as { readonly [Field in Key]: T });
}

function readObject(document: unknown): Record<string, unknown> | undefined {
  if (typeof document !== 'object' || document === null || Array.isArray(document)) return undefined;
  return document as Record<string, unknown>;
}

function readDescriptor(document: unknown): TraceTargetDescriptor | undefined {
  const raw = readObject(document);
  if (raw === undefined) return undefined;
  const descriptor: Record<string, string | true | TracePosition> = {};
  for (const field of DESCRIPTOR_FIELDS) {
    const value = raw[field];
    if (value === undefined) continue;
    if (typeof value !== 'string' || value.length > MAX_TRACE_DESCRIPTOR_CHARS) return undefined;
    if (value !== '') descriptor[field] = value;
  }
  if (Object.keys(descriptor).length === 0) return undefined;
  if (raw['position'] !== undefined) {
    const position = readPosition(raw['position']);
    if (position === undefined) return undefined;
    descriptor['position'] = position;
  }
  if (raw['twinsWithoutTestId'] !== undefined) {
    if (raw['twinsWithoutTestId'] !== true || descriptor['testId'] === undefined) return undefined;
    descriptor['twinsWithoutTestId'] = true;
  }
  if (raw['countedOnEarlierLook'] !== undefined) {
    if (raw['countedOnEarlierLook'] !== true || (descriptor['position'] === undefined && descriptor['twinsWithoutTestId'] === undefined)) return undefined;
    descriptor['countedOnEarlierLook'] = true;
  }
  return descriptor;
}

function readPosition(document: unknown): TracePosition | undefined {
  const { index, of } = readObject(document) ?? {};
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(of)) return undefined;
  if ((of as number) < 1 || (of as number) > MAX_TRACE_POSITION_OF) return undefined;
  if ((index as number) < 0 || (index as number) >= (of as number)) return undefined;
  return { index: index as number, of: of as number };
}

function isDigest(value: unknown): value is string {
  return typeof value === 'string' && SHA256_HEX.test(value);
}

function readProvenance(document: unknown): ActionTrace['recordedFor'] {
  const raw = readObject(document);
  if (raw === undefined) return undefined;
  const testId = readBoundedText(raw['testId'], MAX_TRACE_DESCRIPTOR_CHARS);
  const targetId = readBoundedText(raw['targetId'], MAX_TRACE_DESCRIPTOR_CHARS);
  const instructionDigest = raw['instructionDigest'];
  if (testId === undefined || targetId === undefined) return undefined;
  const paramsDigest = readOptional(raw, 'paramsDigest', accept(isDigest));
  const callIndex = readOptional(raw, 'callIndex', accept(isIndex));
  if (paramsDigest === undefined || callIndex === undefined) return undefined;
  const agent = readOptional(raw, 'agent', (value) => readBoundedText(value, MAX_TRACE_DESCRIPTOR_CHARS));
  const actor = readOptional(raw, 'actor', (value) => readBoundedText(value, MAX_TRACE_DESCRIPTOR_CHARS));
  if (actor === undefined) return undefined;
  const digest = raw['callDigest'];
  if (digest === null || isDigest(digest)) return { testId, targetId, callDigest: digest, ...callIndex, ...actor };
  if (!isDigest(instructionDigest)) return undefined;
  const identityDigest = readOptional(raw, 'identityDigest', accept(isDigest));
  if (agent === undefined || identityDigest === undefined) return undefined;
  return { testId, targetId, instructionDigest, ...paramsDigest, ...callIndex, ...agent, ...actor, ...identityDigest };
}

function readInputPaths(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_TRACE_UPLOAD_PATHS) return undefined;
  return each(value, readInputText);
}

function readKey(value: unknown, maxChars: number): string | undefined {
  return typeof value === 'string' && value !== '' && value.length <= maxChars ? value : undefined;
}

function readInputText(value: unknown): string | undefined {
  if (typeof value !== 'string' || value === '' || value.length > MAX_TRACE_INPUT_CHARS) {
    return undefined;
  }
  return value;
}

function readTypedValue(value: unknown): string | undefined {
  return value === '' ? value : readInputText(value);
}
