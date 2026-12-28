import { canonicalDigest } from '../internal/ids.ts';
import type { JsonValue } from '../types.ts';
import { isLiteral } from '../agent/derived.ts';
import type { RecordedAction } from './trace.ts';
import { priorScopeLabel, resultScopeLabel, scopeBeforeTap } from '../agent/container-label.ts';
import { INTERACTIVE_ROLES, redactNode, type NodeRedaction, type RedactedNode } from '../agent/observation.ts';
import { shownText } from '../engine/resolve.ts';
import { isPlainObject } from '../internal/options.ts';
import { CLOCK_TIME, DAY_MONTH_DATE, ISO_DATE, MONTH_DAY_DATE } from '../internal/dates.ts';
import { normalizeText } from '../internal/text.ts';

export const REPLAY_PREDICATES = ['visible', 'hidden', 'checked', 'unchecked', 'exact', 'contains', 'pattern', 'value', 'count'] as const;
export const MAX_VERIFY_CHECKS = 6;
const fields = new Set(['testId', 'role', 'name', 'text', 'withinTestId', 'withinLabel', 'beforeLabel', 'check', 'expected']);

/**
 * One condition a cached step must meet on the final screen before its replay
 * passes. It finds its element by exactly one of `testId`, `role` or `text`.
 */
export interface ReplayCheck {
  /** Test ID of the element. */
  readonly testId?: string;
  /** Role of the element, narrowed by `name` when present. */
  readonly role?: string;
  /** Accessible name. Only valid with `role`. */
  readonly name?: string;
  /** Exact visible text of the element. */
  readonly text?: string;
  /** Test ID of the one container to search in. */
  readonly withinTestId?: string;
  /** Label the `withinTestId` container must show, so a reused row does not match. */
  readonly withinLabel?: string;
  /** Label that container showed before the action, when the action changed it. */
  readonly beforeLabel?: string;
  /** Condition to test. `pattern` accepts one `{positive}` or `{integer}` slot in `expected`. */
  readonly check: (typeof REPLAY_PREDICATES)[number];
  /** Expected text, value, pattern or count. Required by `exact`, `contains`, `pattern`, `value` and `count`. */
  readonly expected?: string;
}

function numericSlot(pattern: string): { prefix: string; suffix: string; positive: boolean } | undefined {
  const [prefix, slot, suffix, extra] = normalizeText(pattern).split(/\{(positive|integer)\}/u);
  if (prefix === undefined || suffix === undefined || extra !== undefined || !/\p{L}/u.test(prefix + suffix)) return undefined;
  if (/[{}]/u.test((prefix + suffix).replace(/\{\{param:[^{}]+\}\}/gu, ''))) return undefined;
  return { prefix, suffix, positive: slot === 'positive' };
}

const GROUPED = String.raw`\d{1,3}([,.' ])\d{3}(?:\1\d{3})*`;
const LAKHS = String.raw`\d{1,2}(?:,\d{2})+,\d{3}`;
const INTEGER = new RegExp(String.raw`^(?:\d+|${GROUPED}|${LAKHS})$`, 'u');
const DECIMAL = new RegExp(String.raw`^(?:\d+(?:[.,]\d+)?|${GROUPED}(?:(?!\1)[.,]\d+)?|${LAKHS}(?:\.\d+)?)$`, 'u');

export function matchesPattern(expected: string, text: string): boolean {
  const slot = numericSlot(expected);
  const actual = normalizeText(text);
  if (!slot || !actual.startsWith(slot.prefix) || !actual.endsWith(slot.suffix)) return false;
  const number = actual.slice(slot.prefix.length, actual.length - slot.suffix.length);
  return slot.positive ? DECIMAL.test(number) && /[1-9]/u.test(number) : INTEGER.test(number);
}

const RECORD_ID = /^[A-Z]?[a-z]+(?:-[a-z]+)*(?:-\d+)+$/u;
const KNOWN_TOKEN = /^(?:sk_|gh[a-z]_|eyJ)/u;

export function resemblesCredential(text: string): boolean {
  return text.replace(/\{\{param:.*?\}\}/gsu, '_').split(/\s+/u).some((word) => {
    if (word.length < 12 || !/[0-9]/u.test(word) || !/[a-z]/iu.test(word)) return false;
    if (/^[\w.+-]+@[\w.-]+\.[a-z]+$/iu.test(word) || /^\$[\d,.]+\/[a-z]+$/iu.test(word)) return false;
    if (/^[a-z]+-\d{4}-Q[1-4]$/iu.test(word) || RECORD_ID.test(word)) return false;
    if (KNOWN_TOKEN.test(word) || /[!#$%&*+?]/u.test(word)) return true;
    if (!/[A-Z]/u.test(word) || !/[a-z]/u.test(word)) return false;
    return /\w@/u.test(word) || (/\d\D+\d/u.test(word) && /^[\w-]+$/u.test(word));
  });
}

interface ReadChecksOptions {
  readonly checkCredentials?: boolean;
  readonly exempt?: readonly string[];
  readonly invalid?: (problem: string) => void;
}

function withoutExempt(text: string, exempt: readonly string[]): string {
  return exempt.reduce((rest, value) => {
    if (!value) return rest;
    const literal = value.replace(/[\\^$.*+?()[\]{}|]/gu, String.raw`\$&`);
    return rest.replace(new RegExp(String.raw`(?<![\p{L}\p{N}])${literal}(?![\p{L}\p{N}])`, 'gu'), '_'.repeat(value.length));
  }, text);
}

interface CheckProblem {
  readonly field?: string;
  readonly rule: string;
}

function checkProblem(value: unknown, { checkCredentials = true, exempt = [] }: Omit<ReadChecksOptions, 'invalid'>): CheckProblem | undefined {
  if (!isPlainObject(value)) return { rule: 'must be a mapping' };
  for (const [key, field] of Object.entries(value)) {
    if (!fields.has(key)) return { rule: `has an unknown field. A check takes ${[...fields].join(', ')}` };
    if (typeof field !== 'string') return { field: key, rule: 'must be a quoted string' };
    if (field.length > 240) return { field: key, rule: 'must be at most 240 characters' };
    const cleared = key === 'expected' && value['check'] === 'value' && field === '';
    if (!cleared && !field.trim()) return { field: key, rule: 'must not be empty' };
    if (field.includes('<secret:')) return { field: key, rule: 'must not hold a secret placeholder' };
    if (checkCredentials && key !== 'testId' && key !== 'withinTestId' && resemblesCredential(withoutExempt(field, exempt))) {
      return { field: key, rule: 'looks like a credential, which a recording cannot hold' };
    }
    for (const char of field) {
      if (char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) return { field: key, rule: 'must not hold a tab, a line break or another control character' };
    }
  }
  if (value['withinLabel'] !== undefined && value['withinTestId'] === undefined) return { field: 'withinLabel', rule: 'needs withinTestId' };
  if (value['beforeLabel'] !== undefined && value['withinLabel'] === undefined) return { field: 'beforeLabel', rule: 'needs withinLabel' };
  const { testId, role, name, text, check, expected } = value;
  if ([testId, role, text].filter(Boolean).length !== 1) return { rule: 'needs exactly one of testId, role or text' };
  if (name !== undefined && role === undefined) return { field: 'name', rule: 'needs role' };
  if (!REPLAY_PREDICATES.some((predicate) => predicate === check)) return { field: 'check', rule: `must be one of ${REPLAY_PREDICATES.join(', ')}` };
  if (check === 'visible' && role !== undefined && name === undefined) return { rule: 'needs name to check that a role is visible' };
  if (check === 'pattern') {
    return typeof expected === 'string' && numericSlot(expected) !== undefined
      ? undefined
      : { field: 'expected', rule: 'needs text around exactly one {positive} or {integer} slot' };
  }
  if (check === 'count') {
    const count = Number(expected);
    return Number.isSafeInteger(count) && count >= 0 && String(count) === expected ? undefined : { field: 'expected', rule: 'must be a whole number in quotes' };
  }
  const takesExpected = check === 'exact' || check === 'contains' || check === 'value';
  if (takesExpected === (expected !== undefined)) return undefined;
  return { field: 'expected', rule: takesExpected ? 'is required by exact, contains and value' : 'is only used by exact, contains, pattern, value and count' };
}

export function readChecks(value: unknown, options: ReadChecksOptions = {}): readonly ReplayCheck[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_VERIFY_CHECKS) {
    options.invalid?.(`: must be a list of 1 to ${MAX_VERIFY_CHECKS} checks`);
    return undefined;
  }
  const checks = Array.from<unknown>(value);
  const valid = checks.every((check, index): check is ReplayCheck => {
    const problem = checkProblem(check, options);
    if (problem !== undefined) options.invalid?.(`[${index}]${problem.field === undefined ? '' : `.${problem.field}`}: ${problem.rule}`);
    return problem === undefined;
  });
  return valid ? checks : undefined;
}

export interface RowTap {
  readonly row: RedactedNode;
  readonly id: string;
  readonly path: string | undefined;
}

export function bindRowChecks(
  checks: readonly ReplayCheck[],
  taps: ReadonlyMap<string, RowTap>,
  redaction: NodeRedaction,
  path: string | undefined,
  after: readonly RedactedNode[],
): readonly ReplayCheck[] | undefined {
  const bound: ReplayCheck[] = [];
  for (const { beforeLabel: _old, ...check } of checks) {
    const tap = check.withinTestId && taps.get(check.withinTestId);
    const single = check.check !== 'hidden' && check.check !== 'count';
    if (tap && tap.path === path && single && check.withinLabel) {
      const row = redactNode(tap.row, redaction);
      const next = after.find((node) => node.testId === check.withinTestId && !node.states?.hidden);
      const result = candidates(check, after)?.[0];
      if (next && result && !candidates(check, [row])) {
        const { withinLabel: _label, ...locator } = check;
        const prior = candidates(locator, [row]);
        if (!prior || prior.length > 1) return undefined;
        const beforeLabel = scopeBeforeTap(row, next, tap.id, prior[0]?.ref.id, result.ref.id);
        if (!beforeLabel) return undefined;
        bound.push({ ...check, beforeLabel });
        continue;
      }
    }
    bound.push(check);
  }
  return bound;
}

function candidates(check: ReplayCheck, nodes: readonly RedactedNode[], before = false): RedactedNode[] | undefined {
  let scope = nodes;
  let parent: RedactedNode | undefined;
  const exhaustive = check.check === 'hidden' || check.check === 'count';
  if (check.withinTestId !== undefined) {
    const parents = nodes.filter((node) => node.testId === check.withinTestId && !node.states?.hidden);
    if (parents.length === 0 && !exhaustive) return [];
    if (parents.length !== 1 || (exhaustive && parents[0]?.childrenOutOfView)) return undefined;
    parent = parents[0];
    const descendants = [...(parent?.children ?? [])];
    for (const child of descendants) {
      if (child.children) descendants.push(...child.children);
    }
    scope = descendants;
  }
  if (exhaustive && scope.some((node) => node.childrenOutOfView)) return undefined;
  const matches = scope.filter((node) => {
    if (node.states?.hidden) return false;
    if (check.testId !== undefined) return node.testId === check.testId;
    if (check.text !== undefined) return normalizeText(node.text ?? '') === normalizeText(check.text);
    return node.role === check.role && (check.name === undefined || normalizeText(node.name ?? '') === normalizeText(check.name));
  });
  if (check.withinLabel !== undefined) {
    if (!parent) return undefined;
    const prior = before && ['row', 'listitem', 'article'].includes(parent.role ?? '') ? check.beforeLabel : undefined;
    const same = (label: string | undefined) => label !== undefined && (label === check.withinLabel || label === prior);
    if (same(resultScopeLabel(parent, matches[0]?.ref.id))) return matches;
    if (exhaustive || matches.length || !same(priorScopeLabel(parent))) return undefined;
  }
  return matches;
}

export function resultText(node: RedactedNode): string {
  if (node.states?.hidden || node.states?.secure) return '';
  if (node.text?.trim()) return node.text;
  const contents = node.children?.map(resultText).filter(Boolean).join(' ');
  return contents || shownText(node) || '';
}

function incompleteText(node: RedactedNode): boolean {
  if (node.states?.hidden || node.states?.secure || node.text?.trim()) return false;
  return !!node.childrenOutOfView || !!node.children?.some(incompleteText);
}

function evaluate(check: ReplayCheck, nodes: readonly RedactedNode[], supporting = false, phase: 'before' | 'after' = 'after'): boolean | undefined {
  const matches = candidates(check, nodes, phase === 'before');
  if (!matches || matches.some((node) => node.states?.secure || (node.inputPurpose && node.inputPurpose !== 'none'))) return undefined;
  if (check.check === 'hidden') return matches.length === 0;
  if (check.check === 'count') return matches.length === Number(check.expected);
  if (matches.length > 1) return undefined;
  const node = matches[0];
  if (!node) return false;
  if (check.check !== 'checked' && check.check !== 'unchecked' && check.check !== 'value' && incompleteText(node)) return undefined;
  switch (check.check) {
    case 'visible':
      if (check.testId) return supporting || !(resultText(node) || node.value);
      if (!check.name || node.role === 'dialog' || INTERACTIVE_ROLES.has(node.role ?? '')) return true;
      if (node.text?.trim()) return normalizeText(node.text) === normalizeText(check.name);
      return normalizeText(check.name).includes(normalizeText(resultText(node)));
    case 'checked':
      return node.states?.checked === true;
    case 'unchecked':
      return node.states?.checked === false;
    case 'value':
      return node.value === check.expected;
    case 'pattern':
      return matchesPattern(check.expected ?? '', resultText(node));
    case 'exact':
    case 'contains': {
      const text = normalizeText(resultText(node));
      const expected = normalizeText(check.expected ?? '');
      return check.check === 'exact' ? text === expected : text.includes(expected);
    }
  }
}

function isInput({ check }: ReplayCheck): boolean {
  return check === 'value' || check === 'checked' || check === 'unchecked';
}

export function unprovenResult(checks: readonly ReplayCheck[], actions: readonly RecordedAction[]): string | undefined {
  if (!actions.length) return 'there is no step to verify';
  if (!outcomeChecks(checks).length) {
    return 'needs a positive check such as exact, because contains, hidden, and a count that is zero or has no withinTestId cannot verify a step alone';
  }
  if (!checks.every(isInput)) return undefined;
  const last = actions.findLast((action) => action.name !== 'callTool');
  if (last?.name === 'type' || last?.name === 'typeText' || last?.name === 'select') {
    return checks.some((clause) => clause.check === 'value') ? undefined : 'needs a value check, because the last step fills a control';
  }
  if (last?.name === 'check' || (last?.name === 'tap' && ['checkbox', 'radio', 'switch'].includes(last.target.role ?? ''))) {
    return checks.some((clause) => clause.check === 'checked' || clause.check === 'unchecked')
      ? undefined
      : 'needs a checked or unchecked check, because the last step toggles a control';
  }
  return 'needs a positive check such as exact, because value, checked and unchecked alone only verify a last step that fills or toggles a control';
}

export function canVerify(checks: readonly ReplayCheck[], actions: readonly RecordedAction[]): boolean {
  return unprovenResult(checks, actions) === undefined;
}

function outcomeChecks(checks: readonly ReplayCheck[]): readonly ReplayCheck[] {
  const outcomes = checks.filter((check) => !isInput(check));
  if (!outcomes.length) return checks;
  const positive = outcomes.filter(({ check, expected, withinTestId }) => check !== 'hidden' && check !== 'contains' && (check !== 'count' || (withinTestId && expected !== '0')));
  const specific = positive.filter(({ check, testId }) => check !== 'visible' || !testId);
  return specific.length ? specific : positive;
}

export function unrelatedHeading(
  checks: readonly ReplayCheck[],
  instruction: string,
  params: Readonly<Record<string, JsonValue>> | undefined,
  nodes?: readonly RedactedNode[],
): boolean {
  const outcomes = outcomeChecks(checks);
  return outcomes.length > 0 && outcomes.every((check) => {
    if (check.check !== 'visible' && check.check !== 'exact') return false;
    const role = check.role ?? (nodes && candidates(check, nodes)?.[0]?.role);
    const label = check.expected ?? check.name ?? check.text;
    return role === 'heading' && !!label && !isLiteral(label, instruction, params);
  });
}

export function checksHold(checks: readonly ReplayCheck[], nodes: readonly RedactedNode[]): boolean {
  const outcomes = outcomeChecks(checks);
  return outcomes.length > 0 && outcomes.every((check) => evaluate(check, nodes, false, 'before') === true);
}

function alerts(nodes: readonly RedactedNode[]) {
  return nodes.filter((node) => !node.states?.hidden && (node.role === 'alert' || node.role === 'alertdialog'));
}

const VOLATILE_SPANS: readonly RegExp[] = [
  /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}(?::?\d{2})?)?/gu,
  /\b\d+\s*(?:ms|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?)\b/giu,
  ...[MONTH_DAY_DATE, DAY_MONTH_DATE, ISO_DATE].map(({ source }) => new RegExp(source, 'gi')),
  new RegExp(String.raw`${CLOCK_TIME.source}(?:\s*[ap]\.?m\b\.?)?`, 'gi'),
];

export function maskVolatile(text: string): string {
  return VOLATILE_SPANS.reduce((masked, span) => masked.replace(span, '#'), text);
}

function alertKey(node: RedactedNode, map: (text: string) => string = (text) => text): string {
  const text = [node.name, resultText(node), node.value];
  return JSON.stringify([node.role, node.testId, ...text.map((part) => part && maskVolatile(map(part)))]);
}

export function alertDigest(nodes: readonly RedactedNode[], map?: (text: string) => string): string | undefined {
  const keys = alerts(nodes).map((node) => alertKey(node, map));
  return keys.length ? canonicalDigest(keys.toSorted()) : undefined;
}

export function unexpectedAlert(checks: readonly ReplayCheck[], before: readonly RedactedNode[], after: readonly RedactedNode[], targeted?: RedactedNode): boolean {
  const remaining = new Map<string, number>();
  for (const node of alerts(before)) remaining.set(alertKey(node), (remaining.get(alertKey(node)) ?? 0) + 1);
  const expected = new Set(
    checks
      .filter((check) => check.check === 'exact' || check.check === 'pattern' || (check.check === 'visible' && check.text !== undefined))
      .filter((check) => evaluate(check, after))
      .map((check) => candidates(check, after)?.[0]),
  );
  return alerts(after).some((node) => {
    const count = remaining.get(alertKey(node)) ?? 0;
    remaining.set(alertKey(node), count - 1);
    return count <= 0 && node !== targeted && !expected.has(node);
  });
}

export function assertionHolds(checks: readonly ReplayCheck[], nodes: readonly RedactedNode[]): boolean {
  return checks.length > 0 && checks.every((check) => evaluate(check, nodes) === true);
}

export function checkFailure(
  checks: readonly ReplayCheck[],
  before: readonly RedactedNode[],
  after: readonly RedactedNode[],
  beforeAction: readonly RedactedNode[] = before,
): string | undefined {
  if (checks.length === 0) return 'missing-checks';
  if (unexpectedAlert(checks, beforeAction, after)) return 'unexpected-alert';
  const outcomes = outcomeChecks(checks);
  let fresh = false;
  for (const [index, check] of checks.entries()) {
    const supporting = !outcomes.includes(check);
    if (!evaluate(check, after, supporting)) return `check ${index + 1} (${check.check}) failed`;
    const prior = evaluate(check, before, supporting, 'before');
    const exhaustive = check.check === 'hidden' || check.check === 'count';
    if (prior === undefined && !exhaustive) return 'ambiguous-baseline';
    if (prior === false && !supporting) fresh = true;
  }
  if (outcomes.length === 0) return 'missing-positive-result';
  return fresh ? undefined : 'already-showing';
}
