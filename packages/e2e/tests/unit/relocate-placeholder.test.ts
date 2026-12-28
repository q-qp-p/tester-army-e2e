import { describe, expect, it } from 'vitest';
import type { RedactedNode } from '@e2e-dev/core/lib/agent/observation';
import { redacted } from '../helpers/redacted.ts';
import { describeAction, describeTarget } from '@e2e-dev/core/lib/agent/actions';
import { relocateDescriptor } from '@e2e-dev/core/lib/cache/relocate';

function textbox(id: string, placeholder: string): RedactedNode {
  return redacted({
    ref: { id, revision: 'r' },
    role: 'textbox',
    attributes: { type: 'search', placeholder },
  });
}

describe('relocation by placeholder', () => {
  it('requires the same placeholder on a stable ID without falling back to a different field', () => {
    const field = (id: string, placeholder: string) => redacted({ ...textbox(id, placeholder), name: 'Search', testId: id });
    const products = field('query', 'Search products');
    const target = describeAction({ name: 'tap', node: products, idScope: {} }, (s) => s).target!;
    expect(relocateDescriptor(target, new Map([['query', products]]))).toEqual({ kind: 'found', id: 'query' });
    const changed = new Map([['query', field('query', 'Search people')], ['other', field('other', 'Search products')]]);
    expect(relocateDescriptor(target, changed)).toMatchObject({ kind: 'failed' });
  });

  it('relocates an unnamed field by its placeholder alone', () => {
    const descriptor = describeTarget(textbox('n1', 'Search products'));
    expect(descriptor).toEqual({ role: 'textbox', placeholder: 'Search products' });

    const nodes = new Map<string, RedactedNode>([
      ['m1', textbox('m1', 'Filter tags')],
      ['m2', textbox('m2', 'Search products')],
    ]);
    expect(relocateDescriptor(descriptor!, nodes)).toEqual({ kind: 'found', id: 'm2' });
  });

  it('fails instead of guessing when the placeholder changed or repeats', () => {
    const descriptor = describeTarget(textbox('n1', 'Search products'))!;
    const renamed = new Map<string, RedactedNode>([['m1', textbox('m1', 'Find products')]]);
    expect(relocateDescriptor(descriptor, renamed)).toEqual({
      kind: 'failed',
      failure: 'target-not-found',
    });
    const twins = new Map<string, RedactedNode>([
      ['m1', textbox('m1', 'Search products')],
      ['m2', textbox('m2', 'Search products')],
    ]);
    expect(relocateDescriptor(descriptor, twins)).toEqual({
      kind: 'failed',
      failure: 'target-ambiguous',
      candidates: ['m1', 'm2'],
    });
  });
});
