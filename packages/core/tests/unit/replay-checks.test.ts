import { describe, expect, it } from 'vitest';
import { parentsOf } from '../../src/agent/actions.ts';
import { resultLocator } from '../../src/cache/relocate.ts';
import { redactNode, type RedactedNode } from '../../src/agent/observation.ts';
import { bindRowChecks, checkFailure, checksHold, readChecks } from '../../src/cache/checks.ts';
import type { SemanticNode } from '../../src/engine/contract.ts';

function node(id: string, fields: Omit<SemanticNode, 'ref'>): RedactedNode {
  return redactNode({ ref: { id, revision: 'r' }, ...fields }, { redact: (text) => text, redactCut: (text) => text });
}

const saved = { testId: 'result', check: 'exact', expected: 'Saved' } as const;
const result = node('status', { testId: 'result', role: 'status', text: 'Saved' });

describe('replay checks', () => {
  it('rejects the entire recording when a clause would lose a constraint', () => {
    const count = { role: 'row', check: 'count', expected: '2' };
    expect(readChecks([saved, count])).toEqual([saved, count]);
    const invoice = { testId: 'order1Status', withinTestId: 'step2Summary', check: 'exact', expected: 'Invoice-1042' };
    for (const expected of ['Invoice-1042', 'qa+1@example.com', 'Invoice-2024-Q1 paid', 'Plan: $1,299.00/year', 'Invoice-2024-001', 'Ticket-12-345 closed']) {
      expect(readChecks([{ ...invoice, expected }])).toEqual([{ ...invoice, expected }]);
    }
    expect(readChecks([{ ...invoice, check: 'value', expected: '' }])).toBeDefined();
    for (const clause of [
      { ...saved, role: 'status' },
      { ...saved, expected: '' },
      { ...saved, selector: '.success' },
      { ...saved, check: 'visible' },
      { ...saved, expected: '<secret:token>' },
      { ...saved, expected: 'Temporary password aB3!kQ9#xZ2$mN7%' },
      { text: 'Xk7q-R2p_Lm9Tz4w', check: 'visible' },
      { ...saved, expected: `Key ${['sk', 'live', '4eC39HqLyjWDarjtT1zdp7dc'].join('_')}` },
      { ...saved, expected: ['ghp', '16c7e42f292c6912e7710c838347ae178b4a'].join('_') },
      { ...saved, expected: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln' },
      { ...saved, expected: 'P@ssw0rd1234' },
      { ...saved, expected: 'aB3dE6gH9jK2' },
      { ...count, expected: '2 rows' },
    ]) expect(readChecks([saved, clause])).toBeUndefined();
  });

  it('accepts a token-shaped unique() value as whole words only', () => {
    const exempt = ['Acme-3f9a2b1c', 'a'];
    const checks = [{ ...saved, expected: 'Created Acme-3f9a2b1c' }];
    expect(readChecks(checks)).toBeUndefined();
    expect(readChecks(checks, { exempt })).toEqual(checks);
    expect(readChecks([{ ...saved, expected: 'Acme-3f9a2b1c aB3dE6gH9jK2' }], { exempt })).toBeUndefined();
  });

  it('follows a tapped row whose own button and sibling count both change', () => {
    const card = (action: string, likes: string, state: string, title = 'Budget post') => {
      const heading = node('title', { role: 'heading', name: title });
      const status = node('state', { role: 'status', name: state, text: state });
      const buttons = [node('act', { role: 'button', name: action }), node('likes', { role: 'button', name: likes })];
      return [node('card', { role: 'article', testId: 'post', children: [heading, status, ...buttons] }), heading, status, ...buttons] as const;
    };
    const before = card('Archive', 'Like 12', 'Active');
    const after = card('Restore', 'Like 13', 'Archived');
    const nodes = new Map(after.map((item) => [item.ref.id, item]));
    const checks = [{ ...resultLocator(after[2], 'visible', nodes, parentsOf(nodes)), check: 'visible' }] as const;
    const taps = new Map([['post', { row: before[0], id: 'act', path: '/' }]]);
    const plain = { redact: (text: string) => text, redactCut: (text: string) => text };
    const bound = bindRowChecks(checks, taps, plain, '/', after)!;
    expect(checkFailure(bound, before, after)).toBeUndefined();
    expect(checkFailure(bound, before, card('Restore', 'Like 13', 'Archived', 'Forecast'))).toBe('check 1 (visible) failed');
  });

  it.each([true, false])('checks every sibling button when the status changes (stable ID %s)', (stable) => {
    const row = (text: string, name: string) => {
      const status = node('status', { text, ...(stable && { testId: 'payment' }) });
      const badge = node('badge', { text: 'Active' });
      const buttons = [node('archive', { role: 'button', name: 'Archive' }), node('title', { role: 'button', name })];
      return [node('row', { role: 'row', testId: 'item', children: [status, badge, ...buttons] }), status, badge, ...buttons] as const;
    };
    const paid = row('Paid', 'Budget');
    const nodes = new Map(paid.map((item) => [item.ref.id, item]));
    const locator = resultLocator(paid[1], 'exact', nodes, parentsOf(nodes));
    const checks = [{ ...locator, check: 'exact', expected: 'Paid' }] as const;
    expect(checkFailure(checks, row('Pending', 'Budget'), paid)).toBeUndefined();
    expect(checkFailure(checks, row('Pending', 'Budget'), row('Paid', 'Forecast'))).toBe('check 1 (exact) failed');
    expect(checkFailure(checks, row('Pending', 'Forecast'), paid)).toBe('ambiguous-baseline');
  });

  it('keeps a picked result on the intended invoice when rows reorder or disappear', () => {
    const invoice = (id: string, text: string, title = id) => {
      const status = node(id + '-status', { testId: 'result', text });
      const label = node(id + '-title', { text: title });
      return [node(id, { role: 'listitem', testId: id, children: [status, label] }), status, label] as const;
    };
    const paid = invoice('invoice-427', 'Paid');
    const other = invoice('invoice-428', 'Paid');
    const nodes = new Map([...paid, ...other].map((item) => [item.ref.id, item]));
    const locator = resultLocator(paid[1], 'exact', nodes, parentsOf(nodes));
    const checks = [{ ...locator, check: 'exact', expected: 'Paid' }] as const;
    const before = [...invoice('invoice-427', 'Pending'), ...other];
    expect(checkFailure(checks, before, [...other, ...paid])).toBeUndefined();
    const byText = [{ withinTestId: 'invoice-427', withinLabel: 'invoice-427', text: 'Paid', check: 'visible' }] as const;
    expect(checkFailure(byText, before, [...other, ...paid])).toBeUndefined();
    expect(checkFailure(byText, invoice('invoice-427', 'Pending', 'Other'), paid)).toBe('ambiguous-baseline');
    expect(checkFailure(checks, before, [...other, ...invoice('invoice-427', 'Declined')])).toBe('check 1 (exact) failed');
    expect(checkFailure(checks, before, other)).toBe('check 1 (exact) failed');
    expect(checkFailure(checks, before, invoice('invoice-427', 'Paid', 'Forecast'))).toBe('check 1 (exact) failed');
    expect(checkFailure(checks, invoice('invoice-427', 'Pending', 'Forecast'), paid)).toBe('ambiguous-baseline');
  });

  it('checks the entire filtered list when its text lives on its children', () => {
    const mug = node('mug', { role: 'listitem', text: 'Mug' });
    const plate = node('plate', { role: 'listitem', text: 'Plate' });
    const list = (...children: RedactedNode[]) => node('list', { testId: 'products', text: '', children });
    const checks = [{ testId: 'products', check: 'exact', expected: 'Mug' }] as const;
    expect(checkFailure(checks, [list(mug, plate)], [list(mug)])).toBeUndefined();
    expect(checksHold(checks, [list(mug, plate)])).toBe(false);
    const partial = node('page', { children: [mug], childrenOutOfView: 1 });
    expect(checksHold(checks, [list(partial)])).toBe(false);
  });

  it('checks a fresh positive reading without accepting zero or an unavailable reading', () => {
    const checks = [{ testId: 'download', check: 'pattern', expected: 'Download {positive} Mbps' }] as const;
    const reading = (text: string) => [node('reading', { testId: 'download', text })];
    expect(checkFailure(checks, [], reading('Download 16.03 Mbps'))).toBeUndefined();
    expect(checksHold(checks, reading('Download 1,234.56 Mbps'))).toBe(true);
    expect(checksHold(checks, reading('Download 1,23.4 Mbps'))).toBe(false);
    for (const text of ['Download 1 234,56 Mbps', 'Download 1.234,56 Mbps', 'Download 1,23,456.00 Mbps']) expect(checksHold(checks, reading(text)), text).toBe(true);
    const order = [{ testId: 'download', check: 'pattern', expected: 'Order #{integer} placed' }] as const;
    expect(checksHold(order, reading('Order #1,012 placed'))).toBe(true);
    expect(checksHold(order, reading('Order #1,012.50 placed'))).toBe(false);
    expect(checksHold(checks, reading('Download 0.00 Mbps'))).toBe(false);
    expect(checksHold(checks, reading('Download unavailable, 0 Mbps'))).toBe(false);
    expect(readChecks([{ ...checks[0], expected: 'Download {anything} Mbps' }])).toBeUndefined();
  });

  it('resolves a named control inside one visible parent and requires an explicit unchecked state', () => {
    const checks = [{ withinTestId: 'cart', role: 'checkbox', name: 'Gift', check: 'unchecked' }] as const;
    const gift = { role: 'checkbox', name: 'Gift' };
    const off = node('off', { ...gift, states: { checked: false } });
    const cart = (...children: RedactedNode[]) => node('section', { testId: 'cart', children });
    const other = node('other', gift);
    expect(checkFailure(checks, [other], [cart(off), other])).toBeUndefined();
    expect(checksHold(checks, [cart(other)])).toBe(false);
    expect(checksHold(checks, [cart(off, other)])).toBe(false);
    expect(checksHold(checks, [cart(off), node('duplicate', { testId: 'cart' })])).toBe(false);
  });

  it('does not let a result slot certify the opposite message', () => {
    const denied = node('status', { testId: 'result', role: 'status', name: 'Saved', text: 'Not Saved' });
    const container = node('wrapper', { testId: 'result', role: 'status', name: 'Saved', children: [denied] });
    for (const message of [denied, container]) {
      expect(checkFailure([{ testId: 'result', check: 'visible' }], [], [message])).toBe('check 1 (visible) failed');
      expect(checkFailure([{ role: 'status', name: 'Saved', check: 'visible' }], [], [message])).toBe('check 1 (visible) failed');
    }
    expect(checkFailure([{ testId: 'result', check: 'contains', expected: 'Saved' }], [], [denied])).toBe('missing-positive-result');
  });

  it('takes the name of a dialog or a control as what it is, whatever text it holds', () => {
    const dialog = node('settings', { role: 'dialog', name: 'Settings', children: [node('theme', { text: 'Choose your theme' }), node('close', { role: 'button', name: 'Close' })] });
    const remove = node('remove', { role: 'button', name: 'Remove item', text: 'x' });
    expect(checkFailure([{ role: 'dialog', name: 'Settings', check: 'visible' }], [], [dialog])).toBeUndefined();
    expect(checkFailure([{ role: 'button', name: 'Remove item', check: 'visible' }], [], [remove])).toBeUndefined();
  });

  it('checks a username field and never a secure one', () => {
    const username = (value: string) => node('username', { role: 'textbox', name: 'Username', inputPurpose: 'username', value });
    const password = node('password', { role: 'textbox', name: 'Password', inputPurpose: 'password', states: { secure: true } });
    expect(checkFailure([saved, { role: 'textbox', name: 'Username', check: 'value', expected: 'ada' }], [username('')], [username('ada'), result])).toBeUndefined();
    expect(checkFailure([saved, { role: 'textbox', name: 'Password', check: 'visible' }], [], [password, result])).toBe('check 2 (visible) failed');
  });

  it('does not credit typing when the saved message already showed', () => {
    const checks = [saved, { testId: 'title', check: 'value', expected: 'Plan' }] as const;
    const title = node('field', { testId: 'title', value: 'Plan' });
    expect(checkFailure(checks, [result], [title, result])).toBe('already-showing');
    expect(checkFailure(checks, [], [title, result])).toBeUndefined();
    expect(checkFailure(checks, [], [title, node('status', { testId: 'result', text: 'Not Saved' })])).toBe('check 1 (exact) failed');
  });

  it('cannot prove removal from a paged list or a missing scope', () => {
    const checks = [{ withinTestId: 'list', text: 'Plan', check: 'hidden' }] as const;
    const row = node('row', { text: 'Plan' });
    const before = [node('list', { testId: 'list', children: [row] }), row];
    const empty = node('list', { testId: 'list' });
    expect(checkFailure(checks, before, [empty])).toBe('missing-positive-result');
    expect(checkFailure([...checks, saved], before, [empty, result])).toBeUndefined();
    expect(checkFailure(checks, before, [node('list', { testId: 'list', childrenOutOfView: 1 })])).toBe('check 1 (hidden) failed');
    expect(checkFailure(checks, before, [])).toBe('check 1 (hidden) failed');
    expect(checkFailure([{ text: 'Plan', check: 'hidden' }], before, [])).toBe('missing-positive-result');
    expect(checkFailure([{ role: 'row', check: 'count', expected: '0' }], [node('r', { role: 'row' })], [])).toBe('missing-positive-result');
  });

  it('rejects an extra alert even when the expected result appears', () => {
    const alert = node('alert', { role: 'alert', text: 'Write failed' });
    const namedAlert = node('notice', { role: 'alert', name: 'Result', text: 'Save failed' });
    expect(checkFailure([{ role: 'alert', name: 'Result', check: 'visible' }], [], [namedAlert])).toBe('unexpected-alert');
    expect(checkFailure([saved], [], [result, alert])).toBe('unexpected-alert');
    expect(checkFailure([saved], [alert], [result, alert])).toBeUndefined();
    const ticking = (text: string) => node('clock', { role: 'alert', text });
    for (const [then, now] of [
      ['Offline since 11:59:58 AM', 'Offline since 12:00:03 PM'],
      ['Synced 2026-10-01T09:00:00Z', 'Synced 2026-10-02T10:30:00Z'],
      ['Backup due October 1st', 'Backup due October 2nd'],
      ['Session ends in 4 minutes', 'Session ends in 3 minutes'],
    ] as const) {
      expect(checkFailure([saved], [ticking(then)], [result, ticking(now)]), now).toBeUndefined();
    }
    expect(checkFailure([saved], [ticking('Offline since 11:59')], [result, ticking('Write failed at 12:00')])).toBe('unexpected-alert');
    expect(checkFailure([saved], [], [node('notice', { role: 'alert', testId: 'result', text: 'Saved' })])).toBeUndefined();
  });
});
