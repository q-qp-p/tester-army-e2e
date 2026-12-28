import type { LocatorExpression, SemanticQuery } from '../engine/surface.ts';
import { bound, describePattern, toTextPattern, type TextPattern } from '../internal/text.ts';
import { redactDiagnostic, TestError, type ErrorDetails } from '../internal/errors.ts';
import type { Role, RoleAlias, RoleOptions, TextMatch, TextMatchOptions } from '../types.ts';

const ROLE_ALIASES: ReadonlyMap<string, Role> = new Map([['img', 'image']]);

export function canonicalRole(role: Role | RoleAlias): Role {
  return ROLE_ALIASES.get(role) ?? (role as Role);
}

export function roleQuery(
  role: Role | RoleAlias,
  options: RoleOptions | undefined,
  scope: LocatorExpression | undefined,
): LocatorExpression {
  const states: Record<string, boolean> = {};
  for (const key of ['checked', 'disabled', 'selected', 'expanded', 'pressed'] as const) {
    const value = options?.[key];
    if (value !== undefined) states[key] = value;
  }
  const query: SemanticQuery = {
    kind: 'role',
    value: { kind: 'string', value: canonicalRole(role), exact: true },
    ...(options?.name !== undefined
      ? { name: toTextPattern(options.name, { exact: options.exact ?? true }) }
      : {}),
    ...(Object.keys(states).length > 0 ? { states } : {}),
    ...(options?.level === undefined ? {} : { level: options.level }),
  };
  return queryExpression(query, options, scope);
}

export function textQuery(
  kind: 'label' | 'placeholder' | 'text' | 'displayValue',
  text: TextMatch,
  options: TextMatchOptions | undefined,
  scope: LocatorExpression | undefined,
): LocatorExpression {
  return queryExpression({ kind, value: toTextPattern(text, { exact: options?.exact ?? true }) }, options, scope);
}

export function testIdQuery(
  id: TextMatch,
  options: { visible?: boolean } | undefined,
  scope: LocatorExpression | undefined,
): LocatorExpression {
  return queryExpression({ kind: 'testId', value: toTextPattern(id, { exact: true }) }, options, scope);
}

function queryExpression(
  query: Omit<SemanticQuery, 'visible'>,
  options: { visible?: boolean } | undefined,
  scope: LocatorExpression | undefined,
): LocatorExpression {
  return {
    kind: 'query',
    query: options?.visible === true ? { ...query, visible: true } : query,
    ...(scope === undefined ? {} : { scope }),
  };
}

export function filterExpression(
  source: LocatorExpression,
  options: { hasText?: TextMatch; hasNotText?: TextMatch; has?: LocatorExpression; hasNot?: LocatorExpression },
): LocatorExpression {
  if (
    options.hasText === undefined &&
    options.hasNotText === undefined &&
    options.has === undefined &&
    options.hasNot === undefined
  ) {
    throw new TestError('INVALID_LOCATOR', 'filter() requires hasText, hasNotText, has, and/or hasNot');
  }
  return {
    kind: 'filter',
    source,
    ...(options.hasText !== undefined ? { hasText: toTextPattern(options.hasText, { exact: false }) } : {}),
    ...(options.hasNotText !== undefined ? { hasNotText: toTextPattern(options.hasNotText, { exact: false }) } : {}),
    ...(options.has !== undefined ? { has: options.has } : {}),
    ...(options.hasNot !== undefined ? { hasNot: options.hasNot } : {}),
  };
}

export function indexExpression(
  source: LocatorExpression,
  index: number | 'first' | 'last',
): LocatorExpression {
  if (typeof index === 'number' && (!Number.isInteger(index) || index < 0)) {
    throw new TestError('INVALID_LOCATOR', `nth() index must be a nonnegative integer, got ${index}`);
  }
  return { kind: 'index', source, index };
}

export function filterSpine(expression: LocatorExpression): LocatorExpression[] {
  const steps: LocatorExpression[] = [];
  let current = expression;
  let filtered = false;
  while (current.kind === 'filter' || current.kind === 'index') {
    if (current.kind === 'filter') filtered = true;
    steps.push(current);
    current = current.source;
  }
  if (!filtered) return [];
  return [current, ...steps.toReversed()];
}

export function expressionHints(expression: LocatorExpression): Pick<ErrorDetails, 'role' | 'name' | 'testId'> {
  switch (expression.kind) {
    case 'union':
      return {};
    case 'query': {
      const { query } = expression;
      const value = patternText(query.value);
      if (query.kind === 'role') {
        return { role: value, ...(query.name === undefined ? {} : { name: patternText(query.name) }) };
      }
      if (query.kind === 'testId') return query.value.kind === 'string' ? { testId: value } : {};
      return { name: value };
    }
    case 'filter':
    case 'index':
      return expressionHints(expression.source);
    case 'custom':
      return expression.source === undefined ? {} : expressionHints(expression.source);
  }
}

function patternText(pattern: TextPattern): string {
  return pattern.kind === 'string' ? pattern.value : pattern.source;
}

const MAX_CUSTOM_VALUE_CHARS = 200;

export function describeExpression(expression: LocatorExpression): string {
  switch (expression.kind) {
    case 'union':
      return `${describeExpression(expression.left)}.or(${describeExpression(expression.right)})`;
    case 'query': {
      const query = expression.query;
      const value = describePattern(query.value);
      const name = query.name === undefined ? '' : `, name: ${describePattern(query.name)}`;
      const loose = [query.value, query.name].some((pattern) => pattern?.kind === 'string' && !pattern.exact);
      const exact = loose ? ', exact: false' : '';
      const level = query.level === undefined ? '' : `, level: ${query.level}`;
      const states = Object.entries(query.states ?? {}).map(([state, on]) => `, ${state}: ${on}`).join('');
      const visible = query.visible === true ? ', visible: true' : '';
      const scope = expression.scope === undefined ? '' : `${describeExpression(expression.scope)} >> `;
      return `${scope}getBy${query.kind[0]!.toUpperCase()}${query.kind.slice(1)}(${value}${name}${exact}${level}${states}${visible})`;
    }
    case 'filter': {
      const parts: string[] = [];
      if (expression.hasText !== undefined) parts.push(`hasText: ${describePattern(expression.hasText)}`);
      if (expression.hasNotText !== undefined) parts.push(`hasNotText: ${describePattern(expression.hasNotText)}`);
      if (expression.has !== undefined) parts.push(`has: ${describeExpression(expression.has)}`);
      if (expression.hasNot !== undefined) parts.push(`hasNot: ${describeExpression(expression.hasNot)}`);
      return `${describeExpression(expression.source)}.filter({ ${parts.join(', ')} })`;
    }
    case 'index':
      return typeof expression.index === 'number'
        ? `${describeExpression(expression.source)}.nth(${expression.index})`
        : `${describeExpression(expression.source)}.${expression.index}()`;
    case 'custom': {
      const scope = expression.scope === undefined ? '' : `${describeExpression(expression.scope)} >> `;
      const source = expression.source === undefined ? '' : describeExpression(expression.source);
      const value = bound(redactDiagnostic(customValueJson(expression.value)), MAX_CUSTOM_VALUE_CHARS);
      if (expression.type === 'selector' && typeof expression.value === 'string') {
        return `${scope}locator(${value})${source === '' ? '' : ` >> ${source}`}`;
      }
      if (expression.type === 'frame' && typeof expression.value === 'string' && source !== '') {
        return `${scope}frameLocator(${value}) >> ${source}`;
      }
      return `${scope}custom(${JSON.stringify(expression.type)}, ${value})${source === '' ? '' : ` >> ${source}`}`;
    }
  }
}

const MAX_CUSTOM_VALUE_DEPTH = 32;

function customValueJson(value: unknown): string {
  try {
    return JSON.stringify(redactStrings(value)) ?? 'null';
  } catch {
    return '"[Unserializable]"';
  }
}

function redactStrings(value: unknown, ancestors: readonly object[] = []): unknown {
  if (typeof value === 'string') return redactDiagnostic(value);
  if (typeof value === 'bigint') return `${value}n`;
  if (typeof value !== 'object' || value === null) return value;
  if (ancestors.includes(value)) return '[Circular]';
  if (ancestors.length >= MAX_CUSTOM_VALUE_DEPTH) return '[Nested]';
  const inside = [...ancestors, value];
  try {
    const json: unknown = typeof (value as { toJSON?: unknown }).toJSON === 'function' ? (value as { toJSON(): unknown }).toJSON() : value;
    if (json !== value) return redactStrings(json, inside);
    if (Array.isArray(value)) return value.map((each: unknown) => redactStrings(each, inside));
    return Object.fromEntries(Object.entries(value).map(([key, each]) => [redactDiagnostic(key), redactStrings(each, inside)]));
  } catch {
    return '[Unreadable]';
  }
}
