import { describe, expect, it } from 'vitest';
import type { SemanticNode } from '@e2e-dev/core/lib/engine/surface';
import { SecretLedger } from '@e2e-dev/core/lib/internal/redact';
import { attemptFixtures } from '../helpers/attempt-fixtures.ts';
import { createFakeEngine } from '../helpers/fake-engine.ts';
import { openInteractiveSession } from '../../src/agent/interactive-session.ts';
import { describeLocate, locateQuery } from '../../src/session-tools/catalog.ts';

function node(role: string, name: string, extra: Partial<SemanticNode> = {}): SemanticNode {
  return { ref: { id: 'l1', revision: 'l1' }, role, name, ...extra };
}

const keep = (text: string): string => text;

describe('locateQuery', () => {
  it('builds each query kind and the matching screen call, carrying exact: false into both', () => {
    const query = locateQuery({ role: 'button', name: 'Save' });
    expect(query.code).toBe('screen.getByRole("button", "Save")');
    expect(query.expression).toMatchObject({ kind: 'query', query: { kind: 'role', name: { kind: 'string', value: 'Save', exact: true } } });
    const text = locateQuery({ text: 'sign', exact: false });
    expect(text.code).toBe('screen.getByText("sign", { exact: false })');
    expect(text.expression).toMatchObject({ query: { kind: 'text', value: { exact: false } } });
    expect(locateQuery({ label: 'Email' }).code).toBe('screen.getByLabel("Email")');
    expect(locateQuery({ placeholder: 'you@example.test' }).code).toBe('screen.getByPlaceholder("you@example.test")');
    expect(locateQuery({ testId: 'items' }).code).toBe('screen.getByTestId("items")');
  });

  it('rejects zero or several query kinds and a name without a role', () => {
    expect(() => locateQuery({})).toThrow(/exactly one of role, text, label, placeholder, or testId/);
    expect(() => locateQuery({ role: 'button', text: 'Save' })).toThrow(/exactly one/);
    expect(() => locateQuery({ text: 'Save', name: 'Save' })).toThrow(/name only narrows a role query/);
  });
});

describe('describeLocate', () => {
  it('shows disabled matches and counts matches omitted from the list', () => {
    const query = locateQuery({ role: 'button', name: 'Save' });
    const ambiguous = describeLocate(query, 12, [node('button', 'Save', { states: { disabled: true } })], keep);
    expect(ambiguous).toContain('- button "Save" [disabled]');
    expect(ambiguous).toContain('- and 11 more');
  });

  it('on no match for a role name, points at the text a status shows in observe instead of retrying it as a name', () => {
    const exact = describeLocate(locateQuery({ role: 'status', name: 'Saved.' }), 0, [], keep);
    expect(exact).toContain('LOCATOR_NOT_FOUND');
    expect(exact).toContain('screen.getByRole("status").filter({ hasText: "Saved." })');
    expect(exact).toContain('screen.getByText("Saved.")');
    expect(exact).toContain('observe shows a status by its text');
    expect(exact).not.toContain('Check the accessible name in the observation');
    const loose = describeLocate(locateQuery({ role: 'status', name: 'Saved.', exact: false }), 0, [], keep);
    expect(loose).toContain('screen.getByRole("status").filter({ hasText: "Saved." })');
    expect(loose).toContain('screen.getByText("Saved.", { exact: false })');
    expect(loose).not.toContain('loosen');
    expect(describeLocate(locateQuery({ role: 'alert', name: 'Failed' }), 0, [], keep)).toContain('observe shows an alert by its text');
    expect(describeLocate(locateQuery({ role: 'listitem', name: 'Milk' }), 0, [], keep)).toContain('observe shows a listitem by its text');
    const button = describeLocate(locateQuery({ role: 'button', name: 'Submitt' }), 0, [], keep);
    expect(button).toContain('Check the accessible name in the observation');
    expect(button).not.toContain('hasText');
  });

  it('on no match, offers exact: false only when the query is still exact', () => {
    expect(describeLocate(locateQuery({ text: 'Saved' }), 0, [], keep)).toContain('loosen the match with exact: false');
    expect(describeLocate(locateQuery({ text: 'Saved', exact: false }), 0, [], keep)).not.toContain('loosen');
  });

  it('never shows the value of a secure node', () => {
    const query = locateQuery({ label: 'Password' });
    const text = describeLocate(query, 1, [node('textbox', 'Password', { value: 'hunter2', states: { secure: true } })], keep);
    expect(text).not.toContain('hunter2');
    expect(text).toContain('[secure]');
  });

  it('renders a registered secret in a plain node by its name, never the plaintext', () => {
    const ledger = new SecretLedger([['apiKey', 'sk-live-SUPERSECRET-0000']]);
    const query = locateQuery({ label: 'API key' });
    const filled = node('textbox', 'API key', { value: 'sk-live-SUPERSECRET-0000' });
    const echoed = node('status', 'Saved key', { text: 'Saved sk-live-SUPERSECRET-0000' });
    const text = describeLocate(query, 2, [filled, echoed], ledger.redact);
    expect(text).not.toContain('sk-live-SUPERSECRET-0000');
    expect(text).toContain('- textbox "API key" value "<secret:apiKey>"');
    expect(text).toContain('- status "Saved key" text "Saved <secret:apiKey>"');
  });
});

it('reports withheld pixels only on the command that requested them', async () => {
  const { fixtures, agentRuntime, steps } = await attemptFixtures(createFakeEngine().engine);
  await fixtures.app.open();
  const commands = openInteractiveSession(agentRuntime, undefined, 5_000);
  try {
    await commands.run('screenshot', () => commands.context.observe({ pixels: true }));
    await commands.run('observe', () => commands.context.observe());
    const [first, second] = steps.completed().filter((step) => step.api === 'session');
    expect(first?.visionDegraded).toBe('UNSUPPORTED_CAPABILITY');
    expect(second).toBeDefined();
    expect(second).not.toHaveProperty('visionDegraded');
  } finally {
    await commands.close();
  }
});

it('bounds command history while a session stays open', async () => {
  const { agentRuntime, steps } = await attemptFixtures(createFakeEngine().engine);
  const commands = openInteractiveSession(agentRuntime, undefined, 5_000);
  try {
    for (let i = 0; i < 510; i++) await commands.run('observe', async () => i);
    const history = steps.completed();
    expect(history).toHaveLength(500);
    expect(history[0]?.index).toBe(10);
    expect(history.at(-1)?.index).toBe(509);
  } finally {
    await commands.close();
  }
});
