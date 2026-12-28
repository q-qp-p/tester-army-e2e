import type { SemanticNode } from '@e2e-dev/core/engine';
import type { Observation, RawNode } from './intake.ts';

export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };

export type Entry = Readonly<Record<string, Json>>;

type Boxes = Readonly<Record<string, Json>>;

export interface Semantics {
  readonly documents: readonly (readonly Entry[])[];
  readonly tree: readonly Entry[];
}

export interface Normalized {
  readonly semantics: Semantics;
  readonly boxes: { readonly documents: readonly (readonly Boxes[])[]; readonly tree: readonly Boxes[] };
}

const FIXTURE_ORIGIN = 'http://fixtures';
const BOX_FIELDS = ['rect', 'origin', 'frameInset'] as const;

export function labelOf(node: { readonly role?: unknown; readonly name?: unknown }): string {
  return `${typeof node.role === 'string' ? node.role : 'none'} ${JSON.stringify(typeof node.name === 'string' ? node.name : '')}`;
}

function split(node: Entry): { entry: Entry; boxes: Boxes } {
  const entry: Record<string, Json> = { ...node };
  const boxes: Record<string, Json> = { node: labelOf(node) };
  for (const field of BOX_FIELDS) {
    const box = node[field];
    if (box === undefined || box === null) continue;
    entry[field] = 'box';
    boxes[field] = box;
  }
  return { entry, boxes };
}

function flatten(node: SemanticNode, depth: number, into: Entry[]): Entry[] {
  const { ref: _ref, children, ...rest } = node;
  into.push({ depth, ...(rest as Record<string, Json>) });
  for (const child of children ?? []) flatten(child, depth + 1, into);
  return into;
}

export function normalize(observation: Observation, origin: string): Normalized {
  const { documents, tree } = JSON.parse(JSON.stringify(observation).replaceAll(origin, FIXTURE_ORIGIN)) as { documents: RawNode[][]; tree: SemanticNode };
  const raw = documents.map((nodes) => nodes.map((node) => split(node as Entry)));
  const flat = flatten(tree, 0, []).map(split);
  return {
    semantics: { documents: raw.map((nodes) => nodes.map(({ entry }) => entry)), tree: flat.map(({ entry }) => entry) },
    boxes: { documents: raw.map((nodes) => nodes.map(({ boxes }) => boxes)), tree: flat.map(({ boxes }) => boxes) },
  };
}

interface Page {
  readonly documents: readonly (readonly Json[])[];
  readonly tree: readonly Json[];
}

export function serialize(value: Page): string {
  const lines = (nodes: readonly Json[], indent: string): string => nodes.map((node) => `${indent}${JSON.stringify(node)}`).join(',\n');
  const documents = value.documents.map((nodes) => `    [\n${lines(nodes, '      ')}\n    ]`).join(',\n');
  return `{\n  "documents": [\n${documents}\n  ],\n  "tree": [\n${lines(value.tree, '    ')}\n  ]\n}\n`;
}

export function serializePages(pages: ReadonlyMap<string, Page>): string {
  return `{\n${[...pages].map(([name, page]) => `${JSON.stringify(name)}: ${serialize(page).trimEnd()}`).join(',\n')}\n}\n`;
}
