import { describe, expect, it } from 'vitest';
import type { RedactedNode } from '@e2e-dev/core/lib/agent/observation';
import type { SemanticNode } from '@e2e-dev/core/lib/engine/surface';
import { redacted } from '../helpers/redacted.ts';
import { containerKey, describeAction, parentsOf } from '@e2e-dev/core/lib/agent/actions';
import { SecretLedger } from '@e2e-dev/core/lib/internal/redact';
import { describePosition, recordingIdScope, relocateDescriptor } from '@e2e-dev/core/lib/cache/relocate';

const identity = (text: string): string => text;

function table(): { nodes: Map<string, RedactedNode>; parents: Map<string, string> } {
  const nodes = new Map<string, RedactedNode>();
  const parents = new Map<string, string>();
  const add = (id: string, node: Omit<SemanticNode, 'ref'>, parent?: string): SemanticNode => {
    const full: SemanticNode = { ref: { id, revision: 'r' }, ...node };
    nodes.set(id, redacted(full));
    if (parent !== undefined) parents.set(id, parent);
    return full;
  };
  const c1 = add('c1', { role: 'cell', text: 'Budget draft' }, 'r1');
  const d1 = add('d1', { role: 'button', name: 'Delete' }, 'r1');
  add('r1', { role: 'row', children: [c1, d1] }, 't');
  const c2 = add('c2', { role: 'cell', text: 'Vendor list' }, 'r2');
  const d2 = add('d2', { role: 'button', name: 'Delete' }, 'r2');
  add('r2', { role: 'row', children: [c2, d2] }, 't');
  add('t', { role: 'table', name: 'Documents' });
  return { nodes, parents };
}

describe('container keys', () => {
  it('names the row a control sits in by the row\'s first text', () => {
    const { nodes, parents } = table();
    expect(containerKey('d1', nodes, parents)).toBe('Budget draft');
    expect(containerKey('d2', nodes, parents)).toBe('Vendor list');
    expect(containerKey('c1', nodes, parents)).toBeUndefined();
  });

  it('keeps a leading action button with its own row after reordering, including an icon label', () => {
    const { nodes, parents } = table();
    for (const id of ['1', '2']) {
      const row = nodes.get('r' + id)!;
      const [cell, button] = row.children!;
      nodes.set('r' + id, redacted({ ...row, children: [{ ...button!, text: '×' }, cell!] }));
    }
    const within = containerKey('d1', nodes, parents);
    expect(within).toBe('Budget draft');
    const reordered = new Map([...nodes].toReversed());
    expect(relocateDescriptor({ role: 'button', name: 'Delete', within: within! }, reordered)).toMatchObject({ kind: 'found', id: 'd1' });
  });

  it('uses an unlabelled wrapper ID only while it wraps one button', () => {
    const button = redacted({ ref: { id: 'b', revision: 'r' }, role: 'button', name: 'Checkout (3)' });
    const wrapper = redacted({ ref: { id: 'w', revision: 'r' }, testId: 'checkout', children: [button] });
    const nodes = new Map([button, wrapper].map((node) => [node.ref.id, node]));
    const idScope = recordingIdScope(button, undefined, nodes, parentsOf(nodes));
    const key = describeAction({ name: 'tap', node: button, idScope: idScope! }, identity).target!;
    expect(key).toEqual({ role: 'button', withinTestId: 'checkout', actionLabel: 'Checkout (3)' });
    const renamed = redacted({ ...button, name: 'Checkout (5)' });
    nodes.set('b', renamed);
    nodes.set('w', redacted({ ...wrapper, children: [renamed] }));
    expect(relocateDescriptor(key, nodes)).toMatchObject({ kind: 'failed' });
    expect(relocateDescriptor({ ...key, actionLabel: 'Checkout ({integer})' }, nodes)).toMatchObject({ kind: 'failed' });
    const counter = { role: 'button', withinTestId: 'checkout', actionLabelPattern: 'Checkout ({integer})' };
    expect(relocateDescriptor(counter, nodes)).toEqual({ kind: 'found', id: 'b' });
    expect(relocateDescriptor({ ...counter, within: 'Other cart' }, nodes)).toMatchObject({ kind: 'failed' });
    nodes.set('b', redacted({ ...button, name: 'Refund' }));
    expect(relocateDescriptor(key, nodes)).toMatchObject({ kind: 'failed' });
    nodes.set('b', renamed);
    const other = redacted({ ...button, ref: { id: 'other', revision: 'r' } });
    nodes.set('other', other);
    nodes.set('w', redacted({ ...wrapper, children: [renamed, other] }));
    expect(relocateDescriptor(key, nodes)).toMatchObject({ kind: 'failed' });
  });

  it.each(['link', 'checkbox', 'menuitem', 'other'])('vetoes a reused ID when the label changes (role %s)', (role) => {
    const control = redacted({ ref: { id: 'l', revision: 'r' }, testId: 'open', role, name: 'Open Budget' });
    const nodes = new Map([['l', control]]);
    const idScope = recordingIdScope(control, undefined, nodes, parentsOf(nodes))!;
    const key = describeAction({ name: 'tap', node: control, idScope }, identity).target!;
    expect(relocateDescriptor(key, nodes)).toEqual({ kind: 'found', id: 'l' });
    nodes.set('l', redacted({ ...control, name: 'Open Forecast' }));
    expect(relocateDescriptor(key, nodes)).toMatchObject({ kind: 'failed' });
  });

  it.each([
    ['row', 'Actions'], ['row', 'Actions '.repeat(12)], ['row', ''], ['group', ''],
  ])('checks the title of a recycled %s even with unique IDs (group "%s")', (role, groupName) => {
    const confirm = redacted({ ref: { id: 'b', revision: 'r' }, role: 'button', name: 'Archive', testId: 'archive' });
    const page = (name: string, group = groupName) => {
      const title = redacted({ ref: { id: 't', revision: 'r' }, role: 'button', name });
      const menu = redacted({ ref: { id: 'm', revision: 'r' }, role: 'group', name: group, testId: 'menu', children: [confirm] });
      const status = redacted({ ref: { id: 'a', revision: 'r' }, role: 'text', text: 'Active' });
      const shared = redacted({ ref: { id: 's', revision: 'r' }, role: 'button', name: 'Delete' });
      const scope = redacted({ ref: { id: 'r', revision: 'r' }, testId: 'item', role,
        ...(role === 'group' ? { name } : {}), children: [status, shared, title, group ? menu : confirm] });
      return new Map([scope, confirm, title, status, shared, ...(group ? [menu] : [])].map((node) => [node.ref.id, node]));
    };
    const nodes = page('Budget');
    const parents = parentsOf(nodes);
    const within = containerKey('b', nodes, parents)!;
    const idScope = recordingIdScope(confirm, within, nodes, parents)!;
    const key = describeAction({ name: 'tap', node: confirm, within, idScope }, identity).target!;
    expect(relocateDescriptor(key, nodes)).toEqual({ kind: 'found', id: 'b' });
    expect(relocateDescriptor(key, page('Forecast'))).toMatchObject({ kind: 'failed' });
    expect(relocateDescriptor(key, page('Budget', 'Actions for Forecast'))).toMatchObject({ kind: 'failed' });
  });

  it('keeps a row found when a sibling count changes but not when a numbered title does', () => {
    const page = (likes: string, title = 'Budget post', extra = 'Share') => {
      const label = redacted({ ref: { id: 't', revision: 'r' }, role: 'text', text: title });
      const buttons = ['Archive', likes, `(${likes.slice(5)}) comments`, '×', extra].map((name, index) =>
        redacted({ ref: { id: 'b' + String(index), revision: 'r' }, role: 'button', name }));
      const row = redacted({ ref: { id: 'r', revision: 'r' }, role: 'listitem', children: [label, ...buttons] });
      return new Map([row, label, ...buttons].map((node) => [node.ref.id, node]));
    };
    const nodes = page('Like 12');
    const within = containerKey('b0', nodes, parentsOf(nodes))!;
    expect(within).toBe('["Share","Budget post"]');
    const key = { role: 'button', name: 'Archive', within };
    expect(relocateDescriptor(key, page('Like 1.3K'))).toEqual({ kind: 'found', id: 'b0' });
    expect(relocateDescriptor(key, page('Like 12', 'Forecast post'))).toMatchObject({ kind: 'failed' });
    const invoice = page('Like 12', 'Active', 'Invoice 1042');
    const invoiceKey = { ...key, within: containerKey('b0', invoice, parentsOf(invoice))! };
    expect(relocateDescriptor(invoiceKey, page('Like 12', 'Active', 'Invoice 1043'))).toMatchObject({ kind: 'failed' });
    const shortInvoice = page('Like 12', 'Active', 'Invoice 42');
    const shortInvoiceKey = { ...key, within: containerKey('b0', shortInvoice, parentsOf(shortInvoice))! };
    expect(relocateDescriptor(shortInvoiceKey, page('Like 12', 'Active', 'Invoice 43'))).toMatchObject({ kind: 'failed' });
  });

  it.each([['article', 'heading'], ['article', 'text'], ['row', 'text']])('names a large %s by its %s so its target stays recordable', (role, titleRole) => {
    const title = redacted({ ref: { id: 't', revision: 'r' }, role: titleRole, name: 'Trail Shoe' });
    const buttons = Array.from({ length: 25 }, (_, index) =>
      redacted({ ref: { id: 'b' + String(index), revision: 'r' }, role: 'button', name: 'Colour option ' + String.fromCodePoint(65 + index) }));
    const card = redacted({ ref: { id: 'a', revision: 'r' }, role, children: [title, ...buttons] });
    const nodes = new Map([card, title, ...buttons].map((node) => [node.ref.id, node]));
    const within = containerKey('b0', nodes, parentsOf(nodes))!;
    const described = describeAction({ name: 'tap', node: buttons[0]!, within }, identity);
    expect(described.target?.within).toBe('Trail Shoe');
    expect(described.unsafeTarget).toBeUndefined();
  });

  it.each([['region', 'heading'], ['group', 'heading'], ['region', 'text'], ['group', 'text']])('keeps the document title in a %s with a shared label and %s', (role, titleRole) => {
    const button = redacted({ ref: { id: 'b', revision: 'r' }, role: 'button', name: 'Archive', testId: 'archive' });
    const page = (name: string) => {
      const title = redacted({ ref: { id: 'h', revision: 'r' }, role: titleRole, name });
      const section = redacted({ ref: { id: 's', revision: 'r' }, role, name: 'Documents', children: [title, button] });
      return new Map([button, title, section].map((node) => [node.ref.id, node]));
    };
    const nodes = page('Budget');
    const parents = parentsOf(nodes);
    const within = containerKey('b', nodes, parents)!;
    const idScope = recordingIdScope(button, within, nodes, parents)!;
    const key = describeAction({ name: 'tap', node: button, within, idScope }, identity).target!;
    expect(relocateDescriptor(key, nodes)).toEqual({ kind: 'found', id: 'b' });
    expect(relocateDescriptor(key, page('Forecast'))).toMatchObject({ kind: 'failed' });
  });

  it('keeps a confirmation in its original dialog even when its ID is unique', () => {
    const confirm = redacted({ ref: { id: 'b', revision: 'r' }, role: 'button', name: 'Confirm', testId: 'confirm' });
    const page = (text: string) => {
      const message = redacted({ ref: { id: 'm', revision: 'r' }, role: 'text', text });
      const dialog = redacted({ ref: { id: 'd', revision: 'r' }, role: 'dialog', children: [confirm, message] });
      return new Map([dialog, confirm, message].map((node) => [node.ref.id, node]));
    };
    const nodes = page('Archive Budget?');
    const parents = parentsOf(nodes);
    const within = containerKey('b', nodes, parents)!;
    const idScope = recordingIdScope(confirm, within, nodes, parents)!;
    const key = describeAction({ name: 'tap', node: confirm, within, idScope }, identity).target!;
    expect(relocateDescriptor(key, nodes)).toEqual({ kind: 'found', id: 'b' });
    expect(relocateDescriptor(key, page('Archive Forecast?'))).toMatchObject({ kind: 'failed' });
  });

  it('requires the button label even at an explicitly recorded position', () => {
    const nodes = new Map(['Refund', 'Pay'].map((name) => [name, redacted({ ref: { id: name, revision: 'r' }, role: 'button', testId: 'shared', name })]));
    const key = { role: 'button', testId: 'shared', position: { index: 0, of: 2 }, actionLabel: 'Pay' };
    expect(relocateDescriptor(key, nodes)).toMatchObject({ kind: 'failed' });
    expect(relocateDescriptor({ ...key, actionLabel: 'Refund' }, nodes)).toEqual({ kind: 'found', id: 'Refund' });
  });

  it('records a calculator key independently of the display but honors an explicit scope', () => {
    const button = redacted({ ref: { id: 'b', revision: 'r' }, role: 'button', name: '7', testId: 'Seven' });
    const display = redacted({ ref: { id: 'd', revision: 'r' }, role: 'text', text: '9' });
    const group = redacted({ ref: { id: 'g', revision: 'r' }, role: 'group', children: [display, button] });
    const nodes = new Map([button, display, group].map((node) => [node.ref.id, node]));
    const idScope = recordingIdScope(button, '9', nodes, parentsOf(nodes));
    const key = describeAction({ name: 'tap', node: button, within: '9', idScope: idScope! }, identity).target!;
    expect(key).toEqual({ role: 'button', testId: 'Seven', actionLabel: '7' });
    expect(relocateDescriptor({ ...key, within: '0' }, nodes)).toMatchObject({ kind: 'failed' });
    expect(relocateDescriptor(key, nodes)).toEqual({ kind: 'found', id: 'b' });
  });

  it.each([{ withinTestId: 'document-1', within: 'Budget draft' }, { within: 'Budget draft' }])(
    'stops when the recorded row is recycled or disappears (%o)',
    (scope) => {
      const { nodes, parents } = table();
      for (const id of ['1', '2']) {
        nodes.set('d' + id, redacted({ ...nodes.get('d' + id)!, testId: 'delete' }));
        if ('withinTestId' in scope) nodes.set('r' + id, redacted({ ...nodes.get('r' + id)!, testId: 'document-' + id }));
      }
      const node = nodes.get('d1')!;
      const within = containerKey('d1', nodes, parents)!;
      const idScope = recordingIdScope(node, within, nodes, parents);
      const target = describeAction({ name: 'tap', node, within, idScope: idScope! }, identity).target!;
      expect(target).toEqual({ role: 'button', testId: 'delete', actionLabel: 'Delete', ...scope });
      expect(relocateDescriptor(target, nodes)).toEqual({ kind: 'found', id: 'd1' });
      const row = nodes.get('r1')!;
      nodes.set('r1', redacted({ ...row, children: [nodes.get('c2')!, node] }));
      expect(relocateDescriptor(target, nodes)).toMatchObject({ kind: 'failed' });
      nodes.delete('r1');
      nodes.delete('d1');
      expect(relocateDescriptor(target, nodes)).toMatchObject({ kind: 'failed' });
    },
  );

  it('refuses a duplicated ID even if only one copy still has the recorded role', () => {
    const { nodes } = table();
    for (const id of ['d1', 'c2']) nodes.set(id, redacted({ ...nodes.get(id)!, testId: 'delete' }));
    expect(relocateDescriptor({ role: 'button', testId: 'delete' }, nodes)).toMatchObject({ kind: 'failed', failure: 'target-ambiguous' });
  });

  it('records the key with the action and reads it back in the prose', () => {
    const { nodes } = table();
    const described = describeAction({ name: 'tap', node: nodes.get('d1')!, within: 'Budget draft' }, identity);
    expect(described.target?.within).toBe('Budget draft');
    expect(described.summary).toBe('tap button "Delete" in "Budget draft"');
  });

  it('masks a secret learned after the look and still finds the row by its complete key', () => {
    const token = 'tok_live_9f8e7d6c5b4a3210fedcba9876543210';
    const row = (redact?: (text: string) => string) => {
      const cell: SemanticNode = { ref: { id: 'c', revision: 'r' }, role: 'cell', text: `Deploy key ${'x'.repeat(61)} ${token} rotated` };
      const button: SemanticNode = { ref: { id: 'd', revision: 'r' }, role: 'button', name: 'Delete' };
      const tree: SemanticNode = { ref: { id: 'row', revision: 'r' }, role: 'row', children: [cell, button] };
      return new Map([cell, button, tree].map((node) => [node.ref.id, redacted(node, redact)]));
    };
    const seen = row();
    const within = containerKey('d', seen, parentsOf(seen));
    expect(within).toContain(token);

    const ledger = new SecretLedger([['deployToken', token]]);
    const described = describeAction({ name: 'tap', node: seen.get('d')!, within: within! }, ledger.redact);
    expect(described.target?.within).toBe(`Deploy key ${'x'.repeat(61)} <secret:deployToken> rotated`);
    expect(described.unsafeTarget).toBe(true);
    expect(JSON.stringify(described)).not.toContain(token.slice(0, 6));
    const live = row(ledger.redact);
    expect(relocateDescriptor(described.target!, live)).toEqual({ kind: 'found', id: 'd' });
  });

  it('relocates a same-named control by its row instead of diverging as ambiguous', () => {
    const { nodes } = table();
    expect(relocateDescriptor({ role: 'button', name: 'Delete', within: 'Vendor list' }, nodes)).toEqual({ kind: 'found', id: 'd2' });
    expect(relocateDescriptor({ role: 'button', name: 'Delete' }, nodes)).toMatchObject({ kind: 'failed', failure: 'target-ambiguous' });
    expect(relocateDescriptor({ role: 'button', name: 'Delete', within: 'Offsite plan' }, nodes)).toEqual({ kind: 'failed', failure: 'target-not-found' });
  });

  it('ignores an exact test id in another row before falling back to the name', () => {
    const { nodes } = table();
    nodes.set('d1', redacted({ ...nodes.get('d1')!, testId: 'delete' }));
    const target = { role: 'button', name: 'Delete', testId: 'delete', within: 'Vendor list' };
    expect(relocateDescriptor(target, nodes)).toEqual({ kind: 'found', id: 'd2' });
  });

  it('keys an icon button by its row\'s own label when the row has no other text, and finds it after the rows reorder', () => {
    const list = (order: readonly string[]) => {
      const nodes = new Map<string, RedactedNode>();
      const parents = new Map<string, string>();
      for (const label of order) {
        const button: SemanticNode = { ref: { id: `b-${label}`, revision: 'r' }, role: 'button' };
        nodes.set(`li-${label}`, redacted({ ref: { id: `li-${label}`, revision: 'r' }, role: 'listitem', name: label, children: [button] }));
        nodes.set(button.ref.id, redacted(button));
        parents.set(button.ref.id, `li-${label}`);
      }
      return { nodes, parents };
    };
    const recorded = list(['Alpha', 'Beta']);
    const within = containerKey('b-Alpha', recorded.nodes, recorded.parents);
    expect(within).toBe('Alpha');
    const position = describePosition(recorded.nodes.get('b-Alpha')!, within, recorded.nodes);
    expect(position).toEqual({ index: 0, of: 1 });
    const live = list(['Beta', 'Alpha']);
    expect(relocateDescriptor({ role: 'button', within: within!, position: position! }, live.nodes)).toEqual({ kind: 'found', id: 'b-Alpha' });
  });

  it('does not key a row of a windowed list by whichever twin row is rendered first', () => {
    const list = (first: number) => {
      const nodes = new Map<string, RedactedNode>();
      const parents = new Map<string, string>();
      const rows: SemanticNode[] = [];
      for (let n = first; n < first + 12; n += 1) {
        const label = `Row ${String(n).padStart(4, '0')}`;
        const text: SemanticNode = { ref: { id: `t-${String(n)}`, revision: 'r' }, role: 'text', text: label };
        const row: SemanticNode = { ref: { id: `row-${String(n)}`, revision: 'r' }, role: 'group', name: label, testId: `row-${String(n)}`, children: [text] };
        nodes.set(text.ref.id, redacted(text));
        nodes.set(row.ref.id, redacted(row));
        parents.set(text.ref.id, row.ref.id);
        parents.set(row.ref.id, 'list');
        rows.push(row);
      }
      nodes.set('list', redacted({ ref: { id: 'list', revision: 'r' }, role: 'group', children: rows }));
      return { nodes, parents };
    };
    const recorded = list(500);
    expect(containerKey('row-512', recorded.nodes, recorded.parents)).toBeUndefined();
    expect(containerKey('t-512', recorded.nodes, recorded.parents)).toBeUndefined();
    expect(containerKey('d1', table().nodes, table().parents)).toBe('Budget draft');
    const live = list(501);
    expect(relocateDescriptor({ role: 'group', name: 'Row 0512', testId: 'row-512' }, live.nodes)).toEqual({ kind: 'found', id: 'row-512' });
  });

  it('keys a control by its nearest container only, so rows with no text of their own share no outer label', () => {
    const nodes = new Map<string, RedactedNode>();
    const parents = new Map<string, string>();
    const button: SemanticNode = { ref: { id: 'b', revision: 'r' }, role: 'button' };
    const group: SemanticNode = { ref: { id: 'g', revision: 'r' }, role: 'group', children: [button] };
    const title: SemanticNode = { ref: { id: 't', revision: 'r' }, text: 'Shipping address' };
    nodes.set('r', redacted({ ref: { id: 'r', revision: 'r' }, role: 'region', children: [title, group] }));
    for (const node of [title, group, button]) nodes.set(node.ref.id, redacted(node));
    parents.set('b', 'g');
    parents.set('g', 'r');
    parents.set('t', 'r');
    expect(containerKey('b', nodes, parents)).toBeUndefined();

    const link: SemanticNode = { ref: { id: 'l', revision: 'r' }, role: 'link', name: 'Beta' };
    nodes.set('l', redacted(link));
    nodes.set('li', redacted({ ref: { id: 'li', revision: 'r' }, role: 'listitem', name: 'Beta', children: [link] }));
    parents.set('l', 'li');
    parents.set('li', 'r');
    expect(containerKey('l', nodes, parents)).toBeUndefined();
  });
});
