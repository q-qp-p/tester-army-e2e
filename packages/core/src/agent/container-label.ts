import { collapseText } from '../internal/text.ts';
import type { RedactedNode } from './observation.ts';

const MAX_ROW_BUTTONS = 6;

export function withinParts(within: string): readonly string[] {
  if (!within.startsWith('[')) return [within];
  try {
    const parts: unknown = JSON.parse(within);
    return Array.isArray(parts) && parts.length > 0 && parts.every((part) => typeof part === 'string') ? parts : [within];
  } catch {
    return [within];
  }
}

function firstLeaf(node: RedactedNode, skipButtons: boolean, except?: string): RedactedNode | undefined {
  for (const child of node.children ?? []) {
    if (child.states?.hidden || child.ref.id === except || (skipButtons && child.role === 'button')) continue;
    const own = (child.children?.length ?? 0) === 0 ? (child.text ?? child.name ?? '').trim() : '';
    if (own !== '') return child;
    const deeper = firstLeaf(child, skipButtons, except);
    if (deeper !== undefined) return deeper;
  }
  return undefined;
}

export function firstLeafText(node: RedactedNode, skipButtons = false, except?: string): string | undefined {
  const leaf = firstLeaf(node, skipButtons, except);
  return (leaf?.text ?? leaf?.name)?.trim();
}

function contains(node: RedactedNode, id: string): boolean {
  return node.ref.id === id || (node.children?.some((child) => contains(child, id)) ?? false);
}

export function sectionHeading(node: RedactedNode, except?: string): string | undefined {
  for (const child of node.children ?? []) {
    if (child.states?.hidden) continue;
    if (child.role === 'heading') {
      if (except !== undefined && contains(child, except)) continue;
      return ownLabel(child) ?? firstLeafText(child);
    }
    if (!child.role || child.role === 'generic' || child.role === 'other') {
      const heading = sectionHeading(child, except);
      if (heading) return heading;
    }
  }
  return undefined;
}

export function enclosingRow(id: string, nodes: ReadonlyMap<string, RedactedNode>, parents: ReadonlyMap<string, string>): RedactedNode | undefined {
  for (let key = parents.get(id); key !== undefined; key = parents.get(key)) {
    const parent = nodes.get(key);
    if (!parent || parent.role === 'dialog' || parent.role === 'alert' || parent.role === 'alertdialog') break;
    if (parent.role === 'row' || parent.role === 'listitem' || parent.role === 'article') return parent;
  }
  return undefined;
}

interface RowButton {
  readonly id: string;
  readonly label: string;
}

function rowButtons(row: RedactedNode, except?: string): RowButton[] {
  const buttons: RowButton[] = [];
  const visit = (node: RedactedNode) => {
    if (node.states?.hidden || node.ref.id === except) return;
    if (node.role === 'button') {
      const label = ownLabel(node) ?? firstLeafText(node);
      if (label) buttons.push({ id: node.ref.id, label });
    } else {
      node.children?.forEach(visit);
    }
  };
  visit(row);
  return buttons;
}

function identifyingButtons(buttons: readonly RowButton[]): string[] {
  return buttons.map(({ label }) => label).filter((label) => /[\p{L}\p{N}]/u.test(label));
}

function identifiedByTitle(row: RedactedNode, buttons: readonly string[], except?: string): boolean {
  return buttons.length > MAX_ROW_BUTTONS || (row.role === 'article' && sectionHeading(row, except) !== undefined);
}

export function rowTitle(row: RedactedNode, except?: string): string | undefined {
  const heading = row.role === 'article' ? sectionHeading(row, except) : undefined;
  return heading ?? firstLeafText(row, true, except);
}

export function rowLabel(row: RedactedNode, except: string | undefined, leaf: string | undefined, groups: readonly string[] = []): string | undefined {
  const name = groups.length || !leaf ? ownLabel(row) : undefined;
  const buttons = identifyingButtons(rowButtons(row, except));
  const labels = [...groups, ...(identifiedByTitle(row, buttons, except) ? [] : buttons), leaf, name].filter(Boolean);
  const label = labels.length > 1 ? JSON.stringify(labels) : labels[0];
  return label && collapseText(label);
}

export function resultScopeLabel(parent: RedactedNode, resultId?: string): string | undefined {
  if (parent.role === 'row' || parent.role === 'listitem' || parent.role === 'article') {
    return rowLabel(parent, resultId, rowTitle(parent, resultId));
  }
  const label = ownLabel(parent);
  return label && collapseText(label);
}

export function priorScopeLabel(parent: RedactedNode): string | undefined {
  return resultScopeLabel(parent, firstLeaf(parent, true)?.ref.id);
}

export function scopeBeforeTap(before: RedactedNode, after: RedactedNode, tapped: string, priorResult: string | undefined, result: string): string | undefined {
  if (before.role !== after.role || !['row', 'listitem', 'article'].includes(before.role ?? '')) return undefined;
  const prior = rowButtons(before, priorResult);
  const index = prior.findIndex((button) => button.id === tapped);
  if (index < 0) return undefined;
  const next = rowButtons(after, result);
  if (next.length === prior.length) next.splice(index, 1);
  prior.splice(index, 1);
  const leaf = rowTitle(after, result);
  const kept = identifyingButtons(prior);
  const shown = identifyingButtons(next);
  const titled = identifiedByTitle(before, kept, priorResult) && identifiedByTitle(after, shown, result);
  if (!titled && (kept.length !== shown.length || kept.some((label, i) => label !== shown[i]))) return undefined;
  if (!leaf && (ownLabel(before) !== ownLabel(after) || (!kept.length && !ownLabel(after)))) return undefined;
  if (rowTitle(before, priorResult) !== leaf) {
    if (priorResult !== undefined || rowTitle(before, firstLeaf(before, true)?.ref.id) !== leaf) return undefined;
  }
  return rowLabel(before, priorResult, leaf);
}

export function ownLabel(node: RedactedNode): string | undefined {
  const label = (node.name ?? node.text ?? '').trim();
  return label === '' ? undefined : label;
}
