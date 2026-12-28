import { redactNode, type RedactedNode } from '@e2e-dev/core/lib/agent/observation';
import type { SemanticNode } from '@e2e-dev/core/lib/engine/surface';

const asWritten = (text: string): string => text;

export function redacted(node: SemanticNode, redact: (text: string) => string = asWritten): RedactedNode {
  return redactNode(node, redact);
}

export function redactedNodes(list: readonly SemanticNode[], redact?: (text: string) => string): Map<string, RedactedNode> {
  return new Map(list.map((node) => [node.ref.id, redacted(node, redact)]));
}
