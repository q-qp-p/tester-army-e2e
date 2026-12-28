import { EngineError } from '@e2e-dev/core/engine';
import type { ProjectedNode } from './nodes.ts';
import type { MobilePlatform } from './options.ts';
import { parseChain, type SelectorChain } from './selector-chain.ts';

export type CompiledSelector = (entries: readonly ProjectedNode[]) => ProjectedNode[];

export function compileSelector(raw: string, platform: MobilePlatform): CompiledSelector {
  const chain = parsed(raw);
  return (entries) => {
    const candidates = new Set(entries);
    const nodes = withAncestors(entries);
    return chain({
      nodes: nodes.map((entry) => entry.raw),
      platform,
      isCandidate: (position) => candidates.has(nodes[position] as ProjectedNode),
      appNameOf: (position) => nodes[position]?.appName,
    }).flatMap((position) => nodes[position] ?? []);
  };
}

function withAncestors(entries: readonly ProjectedNode[]): readonly ProjectedNode[] {
  const nodes = new Set<ProjectedNode>();
  for (const entry of entries) {
    const missing = [entry];
    for (let { parent } = entry; parent !== undefined && !nodes.has(parent); { parent } = parent) missing.push(parent);
    for (const node of missing.toReversed()) nodes.add(node);
  }
  return [...nodes];
}

function parsed(raw: string): SelectorChain {
  try {
    return parseChain(raw);
  } catch (cause) {
    throw new EngineError('ENGINE_FAILURE', `invalid selector ${JSON.stringify(raw)}: ${(cause as Error).message}`, { retryable: false, cause });
  }
}
