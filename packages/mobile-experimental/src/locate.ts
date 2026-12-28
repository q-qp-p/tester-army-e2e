import {
  EngineError,
  matchesText,
  type LocatorExpression,
  type SemanticNode,
  type SemanticQuery,
  type TextPattern,
} from '@e2e-dev/core/engine';
import { isWithin, type ProjectedNode } from './nodes.ts';
import type { MobilePlatform } from './options.ts';
import { compileSelector } from './selector.ts';

export function resolveExpression(
  expression: LocatorExpression,
  index: readonly ProjectedNode[],
  platform: MobilePlatform,
): ProjectedNode[] {
  switch (expression.kind) {
    case 'union': {
      const matches = new Set([
        ...resolveExpression(expression.left, index, platform),
        ...resolveExpression(expression.right, index, platform),
      ]);
      return index.filter((entry) => matches.has(entry));
    }
    case 'query': {
      const candidates =
        expression.scope === undefined ? index : descendantsOf(resolveExpression(expression.scope, index, platform), index);
      const full = candidates.filter((entry) => matchesQuery(entry, expression.query, false));
      const matches =
        full.length === 0 && platform === 'android' && expression.query.kind === 'testId'
          ? candidates.filter((entry) => matchesQuery(entry, expression.query, true))
          : full;
      return ECHOED_QUERY_KINDS.has(expression.query.kind) ? innermostOnly(matches) : matches;
    }
    case 'filter': {
      const source = new Set(resolveExpression(expression.source, index, platform));
      return index.filter((entry, position) => {
        if (!source.has(entry)) return false;
        let descendants: ProjectedNode[] | undefined;
        const within = () => {
          if (descendants !== undefined) return descendants;
          let end = position + 1;
          while (end < index.length && isWithin(index[end]!, entry)) end++;
          descendants = index.slice(position + 1, end);
          return descendants;
        };
        if (expression.hasText !== undefined && !subtreeHasText(entry, within, expression.hasText)) return false;
        if (expression.hasNotText !== undefined && subtreeHasText(entry, within, expression.hasNotText)) return false;
        if (expression.has !== undefined && resolveExpression(expression.has, within(), platform).length === 0) return false;
        if (expression.hasNot !== undefined && resolveExpression(expression.hasNot, within(), platform).length > 0) return false;
        return true;
      });
    }
    case 'index': {
      const source = resolveExpression(expression.source, index, platform);
      const { index: position } = expression;
      const edge = position === 'first' ? 0 : source.length - 1;
      const picked = source[typeof position === 'number' ? position : edge];
      return picked === undefined ? [] : [picked];
    }
    case 'custom': {
      if (expression.type !== 'selector' || typeof expression.value !== 'string' || expression.source !== undefined) {
        throw new EngineError('UNSUPPORTED_CAPABILITY', `a device surface resolves selectors only, not a custom "${expression.type}" node`, {
          retryable: false,
        });
      }
      const matcher = compileSelector(expression.value, platform);
      return matcher(
        expression.scope === undefined ? index : descendantsOf(resolveExpression(expression.scope, index, platform), index),
      );
    }
  }
}

export function picksByPosition(expression: LocatorExpression): boolean {
  switch (expression.kind) {
    case 'index':
      return true;
    case 'union':
      return picksByPosition(expression.left) || picksByPosition(expression.right);
    case 'filter':
      return picksByPosition(expression.source);
    case 'query':
    case 'custom':
      return expression.scope !== undefined && picksByPosition(expression.scope);
  }
}

const ANDROID_RESOURCE_ID = /^([A-Za-z][\w.]*):id\/(.+)$/;

function matchesWithoutPackage(testId: string, pattern: TextPattern): boolean {
  const match = ANDROID_RESOURCE_ID.exec(testId);
  return match !== null && match[1] !== 'android' && match[2] !== undefined && matchesText(match[2], pattern);
}

const ECHOED_QUERY_KINDS: ReadonlySet<SemanticQuery['kind']> = new Set(['text', 'label']);

function innermostOnly(matches: readonly ProjectedNode[]): ProjectedNode[] {
  return matches.filter((entry, position) => {
    const next = matches[position + 1];
    return next === undefined || !isWithin(next, entry);
  });
}

function descendantsOf(ancestors: readonly ProjectedNode[], index: readonly ProjectedNode[]): ProjectedNode[] {
  if (ancestors.length === 0) return [];
  if (ancestors.length === 1) return index.filter((entry) => isWithin(entry, ancestors[0]!));
  const scopes = new Set(ancestors);
  return index.filter((entry) => {
    for (let parent = entry.parent; parent !== undefined; parent = parent.parent) {
      if (scopes.has(parent)) return true;
    }
    return false;
  });
}

function subtreeHasText(
  entry: ProjectedNode,
  within: () => readonly ProjectedNode[],
  pattern: TextPattern,
): boolean {
  const ownTexts = [entry.node.name, entry.node.text, entry.node.value];
  if (ownTexts.some((text) => text !== undefined && matchesText(text, pattern))) return true;
  return within().some((child) =>
    [child.node.name, child.node.text, child.node.value].some((text) => text !== undefined && matchesText(text, pattern)),
  );
}

const STATE_KEYS = ['checked', 'disabled', 'selected', 'expanded', 'pressed'] as const;

function roleState(node: SemanticNode, key: (typeof STATE_KEYS)[number]): boolean | undefined {
  return key === 'expanded' ? node.states?.expanded : (node.states?.[key] ?? false);
}

function matchesQuery(entry: ProjectedNode, query: SemanticQuery, withoutPackage: boolean): boolean {
  const node = entry.node;
  if (query.visible === true && node.states?.hidden === true) return false;
  switch (query.kind) {
    case 'role': {
      if (query.value.kind !== 'string') {
        throw new EngineError('ENGINE_FAILURE', 'role query value must be a string', { retryable: false });
      }
      if ((node.role ?? '') !== query.value.value) return false;
      if (query.name !== undefined && !matchesText(node.name ?? '', query.name)) return false;
      if (node.states?.hidden === true) return false;
      const wanted = query.states ?? {};
      for (const key of STATE_KEYS) {
        const expected = wanted[key];
        if (expected === undefined) continue;
        if (roleState(node, key) !== expected || (key === 'checked' && node.states?.checked === undefined && entry.raw.checked === 'mixed')) return false;
      }
      if (query.level !== undefined && node.level !== query.level) return false;
      return true;
    }
    case 'label':
      return node.name !== undefined && matchesText(node.name, query.value);
    case 'placeholder': {
      const placeholder = node.attributes?.['placeholder'];
      return placeholder !== undefined && matchesText(placeholder, query.value);
    }
    case 'text': {
      const shown = shownText(node);
      return shown !== undefined && matchesText(shown, query.value);
    }
    case 'displayValue':
      return node.value !== undefined && matchesText(node.value, query.value);
    case 'testId':
      return (
        node.testId !== undefined &&
        (withoutPackage ? matchesWithoutPackage(node.testId, query.value) : matchesText(node.testId, query.value))
      );
  }
}

function shownText(node: Pick<SemanticNode, 'name' | 'text'>): string | undefined {
  return node.text !== undefined && /\S/u.test(node.text) ? node.text : node.name;
}
