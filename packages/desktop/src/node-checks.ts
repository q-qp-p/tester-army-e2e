import { OBSERVED_NAME_LIMIT, OBSERVED_TEXT_LIMIT, resolveExpression, type LocatorExpression, type SemanticNode } from '@e2e-dev/core/engine';
import type { NodeBinding, Rect } from './nodes.ts';

export function sameNode(candidate: NodeBinding, binding: NodeBinding): boolean {
  return binding.stable
    ? candidate.id === binding.id
    : candidate.role === binding.role && candidate.name === binding.name && candidate.testId === binding.testId && sameRect(candidate.rect, binding.rect) && candidate.likeness === binding.likeness;
}

const SELECTED_BY_CLICK = new Set(['row', 'cell', 'treeitem', 'option', 'tab']);

export function pressable(binding: NodeBinding): boolean {
  return binding.actions.includes('Click') && !SELECTED_BY_CLICK.has(binding.role ?? '');
}

export function ancestors(root: SemanticNode, id: string): string[] {
  const above = (node: SemanticNode): string[] | undefined => {
    if (node.ref.id === id) return [];
    for (const child of node.children ?? []) {
      const below = above(child);
      if (below !== undefined) return [node.ref.id, ...below];
    }
    return undefined;
  };
  return above(root) ?? [];
}

export function holds(rect: Rect, point: { readonly x: number; readonly y: number }): boolean {
  return point.x >= rect.x && point.y >= rect.y && point.x < rect.x + rect.width && point.y < rect.y + rect.height;
}

export function bounded(node: SemanticNode): SemanticNode {
  const cut = (text: string | undefined, limit: number): { readonly text?: string } => (text === undefined ? {} : { text: text.length > limit ? text.slice(0, limit) : text });
  const name = cut(node.name, OBSERVED_NAME_LIMIT).text;
  const text = cut(node.text, OBSERVED_TEXT_LIMIT).text;
  const value = cut(node.value, OBSERVED_TEXT_LIMIT).text;
  const selection = cut(node.selection, OBSERVED_TEXT_LIMIT).text;
  return {
    ...node,
    ...(name === undefined ? {} : { name }),
    ...(text === undefined ? {} : { text }),
    ...(value === undefined ? {} : { value }),
    ...(selection === undefined ? {} : { selection }),
    ...(node.children === undefined ? {} : { children: node.children.map(bounded) }),
  };
}

function sameRect(a: Rect | undefined, b: Rect | undefined): boolean {
  return a !== undefined && b !== undefined && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

export function wholeInReadWithItemsOutOfView(expression: LocatorExpression, root: SemanticNode): boolean {
  switch (expression.kind) {
    case 'query':
      return (
        (expression.query.kind === 'role' || expression.query.visible === true) &&
        (expression.scope === undefined || wholeInReadWithItemsOutOfView(expression.scope, root))
      );
    case 'index':
      return wholeInReadWithItemsOutOfView(expression.source, root);
    case 'union':
      return wholeInReadWithItemsOutOfView(expression.left, root) && wholeInReadWithItemsOutOfView(expression.right, root);
    case 'filter': {
      if (!wholeInReadWithItemsOutOfView(expression.source, root)) return false;
      const conditions = [expression.has, expression.hasNot, expression.hasText, expression.hasNotText].some((condition) => condition !== undefined);
      return !conditions || !resolveExpression(expression.source, [root]).some(holdsItemsOutOfView);
    }
    default:
      return false;
  }
}

function holdsItemsOutOfView(node: SemanticNode): boolean {
  return (node.childrenOutOfView ?? 0) > 0 || (node.children ?? []).some(holdsItemsOutOfView);
}
