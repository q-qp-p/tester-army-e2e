import { assert, describe, expect, it, vi } from 'vitest';
import type { Observation, SemanticNode } from '@e2e-dev/core/lib/engine/surface';
import {
  changeShape,
  interactiveNodeCount,
  isTransitionalObservation,
  observationShape,
  pixelsForModel,
  prepareObservation,
  projectTree,
  redactNode,
  redactNodesAgain,
  settleObservation,
} from '@e2e-dev/core/lib/agent/observation';
import { OBSERVED_NAME_LIMIT, OBSERVED_TEXT_LIMIT } from '@e2e-dev/core/lib/engine/contract';
import { SecretLedger } from '@e2e-dev/core/lib/internal/redact';
import { ObservationFeed } from '@e2e-dev/core/lib/agent/observation-feed';
import { replayTrace } from '@e2e-dev/core/lib/agent/replay';
import { OperationQueue } from '@e2e-dev/core/lib/internal/operation-queue';
import type { AgentContext } from '@e2e-dev/core/lib/agent/invocation';
import type { StepAccounting } from '@e2e-dev/core/lib/agent/step-accounting';
import { StepRecorder } from '@e2e-dev/core/lib/run/steps';
import { makeHost, trace } from '../helpers/replay-host.ts';

function node(id: string, extra: Partial<SemanticNode> = {}): SemanticNode {
  return { ref: { id, revision: 'r1' }, ...extra };
}

function observation(tree: SemanticNode, pixels?: Observation['pixels']): Extract<Observation, { kind: 'semantic' }> {
  return {
    kind: 'semantic',
    root: tree.ref,
    truncated: false,
    revision: 'r1',
    capturedAt: '2026-01-01T00:00:00.000Z',
    tree,
    viewport: { width: 1280, height: 720 },
    ...(pixels === undefined ? {} : { pixels }),
  };
}

const NO_REDACT = (text: string): string => text;
const PIXELS = { data: new Uint8Array(4), mediaType: 'image/png' as const, width: 2, height: 2, scale: 1 };

function makeFeed(capture: () => Promise<Observation>, api: 'agent.act' | 'agent.assert' = 'agent.act'): ObservationFeed {
  const signal = new AbortController().signal;
  const runtime = {
    engine: { signal, session: { observe: capture } },
    app: {},
    redact: NO_REDACT,
    redactCut: NO_REDACT,
    steps: new StepRecorder('attempt'),
  } as unknown as AgentContext;
  const accounting = {
    api,
    signal,
    checkpoint: () => undefined,
    operation: () => ({ signal, timeoutMs: 1_000 }),
    remainingMs: () => 1_000,
    metrics: { actionSteps: 0, contextBytes: 0, ledgerBytes: 0, observationBytes: 0 },
  } as unknown as StepAccounting;
  return new ObservationFeed(runtime, accounting, new OperationQueue(), {
    pixelsAllowed: false,
    maxObservationBytes: 4_096,
    maxInputTokens: 10_000,
    instructionBytes: 0,
  });
}

it.each([
  [{ onPath: '/checkout' }, 'target-not-found'],
  [{}, 'target-not-found'],
] as const)('keeps the replay guard for %j when the capture budget expires in the queue', async (scope, stopReason) => {
  const capture = vi.fn(async () => observation(node('pay', { role: 'button', name: 'Pay' })));
  const feed = makeFeed(capture);
  const host = makeHost({});
  host.observe = (mode, _target, clock) => {
    vi.setSystemTime(Date.now() + clock!.remainingMs());
    return feed.probe(mode, clock);
  };
  vi.useFakeTimers();
  try {
    const recorded = trace([{ name: 'tap', summary: 'pay', target: { role: 'button', name: 'Pay' }, ...scope }]);
    expect(await replayTrace(host, recorded)).toMatchObject({ completed: false, executed: 0, stopReason });
    expect(capture).not.toHaveBeenCalled();
    expect(host.calls).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

it('enforces tree-only observation requests, projection, and unavailable-tree fallback', async () => {
  let raw: Observation = observation(node('root'), PIXELS);
  const capture = vi.fn(async () => raw);
  const feed = makeFeed(capture, 'agent.assert');
  const view = await feed.observe({ pixels: true });
  expect(capture).toHaveBeenCalledWith(expect.anything(), { automated: true, pixels: false, pixelFallback: false });
  expect(view.pixels).toBeUndefined();
  raw = observation(node('next'));
  await feed.settleNow('raw');
  const previous = feed.lastSeen('root');
  expect(previous?.node.ref.id).toBe('root');
  expect(previous?.observation.viewport).toEqual({ width: 1280, height: 720 });
  expect(previous?.observation).not.toHaveProperty('pixels');
  expect(previous?.observation).not.toHaveProperty('text');
  raw = {
    kind: 'pixels',
    root: node('root').ref,
    revision: 'r2',
    capturedAt: '',
    viewport: { width: 2, height: 2 },
    pixels: PIXELS,
  };
  await expect(feed.observe()).rejects.toMatchObject({ code: 'POLICY_DENIED' });
});

it('flags a step whose screens listed a one-time-code field, and keeps the flag for the rest of the step', async () => {
  const marked = node('root', {
    role: 'document',
    children: [node('box', { role: 'textbox', name: 'Digit 1', inputPurpose: 'one-time-code' })],
  });
  const plain = node('root', { role: 'document', children: [node('box', { role: 'textbox', name: 'Digit 1' })] });
  let screen = marked;
  const withCode = makeFeed(async () => observation(screen));
  await withCode.observe();
  expect(withCode.oneTimeCodeShown).toBe(true);
  screen = plain;
  await withCode.observe();
  expect(withCode.oneTimeCodeShown).toBe(true);
  const without = makeFeed(async () => observation(plain));
  await without.observe();
  expect(without.oneTimeCodeShown).toBe(false);
});

describe('prepareObservation', () => {
  it('keeps unavailable semantics separate from an empty tree and requires permitted evidence', () => {
    const unavailable: Observation = {
      kind: 'pixels',
      root: node('root').ref,
      revision: 'r1',
      capturedAt: '',
      viewport: { width: 2, height: 2 },
      pixels: PIXELS,
    };
    const prepare = (raw: Observation, pixelsAllowed = true) =>
      prepareObservation(raw, { redact: NO_REDACT, redactCut: NO_REDACT, maxBytes: 4_096, pixelsAllowed });
    const prepared = prepare(unavailable);
    expect(prepared.kind).toBe('pixels');
    expect(prepared.text).toContain('semantic capture unavailable');
    expect(prepared.text).toContain('previous node ids are no longer valid');
    expect(prepared.text).toContain('never infer absence');
    expect(prepared).not.toHaveProperty('nodes');
    expect(prepared).not.toHaveProperty('tree');
    expect(() => prepare(unavailable, false)).toThrow(/permitted/);
    const empty = prepare(observation(node('root')));
    expect(empty.kind).toBe('semantic');
    expect(empty.text).not.toContain('unavailable');
  });

  it('keeps the whole address after the origin as the path, fragment included, for the route check to read', () => {
    const at = (location: string) =>
      prepareObservation({ ...observation(node('root')), location }, { redact: NO_REDACT, redactCut: NO_REDACT, maxBytes: 4_096, pixelsAllowed: true }).path;
    expect(at('https://app.example.test/companies?search=a#/orders/42')).toBe('/companies?search=a#/orders/42');
    expect(at('https://app.example.test/companies#top')).toBe('/companies#top');
    expect(at('Settings')).toBe('Settings');
  });

  it('answers that the engine captures no pixels when an observation has none', async () => {
    const untaken = prepareObservation(observation(node('root')), { redact: NO_REDACT, redactCut: NO_REDACT, maxBytes: 4_096, pixelsAllowed: true });
    expect(await pixelsForModel(untaken)).toEqual({ withheld: 'UNSUPPORTED_CAPABILITY' });
  });

  it('serializes the tree with indentation, out-of-view counts, and normalized whitespace/control characters', () => {
    const tree = node('n1', {
      role: 'document',
      name: 'Home',
      children: [
        node('n2', { role: 'heading', name: 'Welcome' }),
        node('n3', { role: 'button', name: 'Buy', states: { disabled: true } }),
        node('n4', { role: 'status', text: 'line\u0007one\n   two  ' }),
        node('n5', {
          role: 'table',
          childrenOutOfView: 1_125,
          states: { focused: true },
          children: [node('n6', { role: 'row', name: 'Finder' })],
        }),
      ],
    });
    const prepared = prepareObservation(observation(tree), { redact: NO_REDACT, redactCut: NO_REDACT, maxBytes: 4_096 });
    expect(prepared.text.split('\n')).toEqual([
      '#n1 document "Home"',
      ' #n2 heading "Welcome"',
      ' #n3 button "Buy" [disabled]',
      ' #n4 status text="line\uFFFDone two"',
      ' #n5 table (1125 more out of view) [focused]',
      '  #n6 row "Finder"',
    ]);
    expect(prepared.revision).toBe('r1');
    assert(prepared.kind === 'semantic');
    expect([...prepared.nodes.keys()]).toEqual(['n1', 'n2', 'n3', 'n4', 'n5', 'n6']);
    expect(prepared.bytes).toBe(Buffer.byteLength(prepared.text));
    expect(projectTree(prepared.tree).children?.[3]?.childrenOutOfView).toBe(1_125);
  });

  it('masks secure fields and redacts registered secrets from every node field across text, tree, and index', () => {
    const secret = 'field-secret-Kq7ZrT2mWx9pLd4sNv8bHc3jFg6y';
    const ledger = new SecretLedger([['probe', secret]]);
    const tree = node('n1', {
      role: 'document',
      children: [
        node('n2', {
          role: 'textbox',
          name: 'Password',
          value: 'should-not-appear',
          inputPurpose: 'password',
          states: { secure: true },
        }),
        node('n3', {
          role: 'button',
          name: `Go ${secret}`,
          text: `seen ${secret}`,
          value: secret,
          testId: secret,
          selector: `[data-testid="${secret}"]`,
          attributes: { [`data-${secret}`]: secret, placeholder: secret },
        }),
        node('n4', { role: secret, name: 'Custom' }),
        node('n5', { role: 'iframe', name: 'Frame', children: [node('n6', { role: 'button', name: 'Inner', framePath: [`iframe[name="${secret}"]`] })] }),
        { ...node('n7', { role: 'status', name: 'Extra' }), extra: secret } as SemanticNode,
      ],
    });
    const prepared = prepareObservation(observation(tree), { redact: ledger.redact, redactCut: ledger.redactCut, maxBytes: 16_384 });
    assert(prepared.kind === 'semantic');
    expect(prepared.text).toContain('value=<secure>');
    expect(prepared.text).toContain('purpose=password');
    expect(prepared.text).not.toContain('should-not-appear');
    expect(prepared.text).toContain('testid="<secret:probe>"');
    expect(prepared.nodes.get('n6')?.framePath).toEqual(['iframe[name="<secret:probe>"]']);
    expect(prepared.nodes.get('n3')?.selector).toBe('[data-testid="<secret:probe>"]');
    expect(prepared.nodes.get('n3')?.attributes).toEqual({ 'data-<secret:probe>': '<secret:probe>', placeholder: '<secret:probe>' });
    expect(prepared.nodes.get('n4')?.role).toBe('<secret:probe>');
    expect(prepared.nodes.get('n7')).toEqual(node('n7', { role: 'status', name: 'Extra' }));
    for (const shown of [prepared.text, JSON.stringify(projectTree(prepared.tree)), JSON.stringify([...prepared.nodes.values()])]) {
      expect(shown).toContain('<secret:probe>');
      expect(shown).not.toContain(secret);
      expect(shown).not.toContain(secret.slice(0, 12));
    }
  });

  it('redacts cut secrets at observed field limits, collapsed multi-line secrets, and leaves uncut or plain fields alone', () => {
    const secret = 'cut-secret-Kq7ZrT2mWx9pLd4sNv8bHc3jFg6yQa1eUo5iRk0tYw2zXn7uM';
    const lead = 'leadqzrtmwxplkdsnvbhcjfg';
    const tail = 'tailyqaeuoirktywzxnumbvcxzlkjhgfdsapoiuytrewqmnbvcxzlkj';
    const ledger = new SecretLedger([
      ['apiKey', secret],
      ['multi', `${lead}\n${tail}`],
      ['phrase', 'correct horse battery staple'],
    ]);
    const cutText = (end: string): string => `${'0'.repeat(OBSERVED_TEXT_LIMIT - end.length)}${end}`;
    const kept = secret.slice(0, 59);
    const collapsedCut = `${lead} ${tail}`.slice(0, lead.length + 15);
    const tree = node('n1', {
      children: [
        node('n2', { role: 'paragraph', text: cutText(kept) }),
        node('n3', { role: 'button', name: `${'0'.repeat(OBSERVED_NAME_LIMIT - 40)}${secret.slice(0, 40)}` }),
        node('n4', { role: 'textbox', value: cutText(secret.slice(0, 20)), selection: cutText(secret.slice(0, 12)) }),
        node('n5', { role: 'paragraph', text: cutText('plain-control-plain') }),
        node('n6', { role: 'paragraph', text: `whole ${secret.slice(0, 20)}` }),
        node('n7', { role: 'textbox', value: `0${cutText(secret.slice(0, 20))}` }),
        node('n8', { role: 'heading', name: `${'x'.repeat(OBSERVED_NAME_LIMIT - collapsedCut.length - 1)} ${collapsedCut}` }),
        node('n9', { role: 'heading', name: 'say correct\n\n  horse battery   staple now', testId: 'correct\t\thorse battery staple' }),
      ],
    });
    const prepared = prepareObservation(observation(tree), { redact: ledger.redact, redactCut: ledger.redactCut, maxBytes: 16_384 });
    assert(prepared.kind === 'semantic');
    const cutLines = prepared.text.split('\n').filter((line) => /#n[234] /.test(line));
    expect(cutLines).toHaveLength(3);
    expect(cutLines.join('\n').match(/<secret:apiKey>/g)).toHaveLength(3);
    for (const line of cutLines) expect(line).not.toContain(secret.slice(0, 12));
    expect(prepared.nodes.get('n4')?.selection).toBeUndefined();
    expect(prepared.nodes.get('n2')?.text).toBe(`${'0'.repeat(OBSERVED_TEXT_LIMIT - kept.length)}<secret:apiKey>`);
    expect(prepared.tree.children?.[0]).toBe(prepared.nodes.get('n2'));
    expect(prepared.nodes.get('n5')?.text).toBe(cutText('plain-control-plain'));
    expect(prepared.nodes.get('n6')).toEqual(tree.children?.[4]);
    expect(prepared.nodes.get('n7')).toEqual(tree.children?.[5]);
    expect(prepared.nodes.get('n9')).toMatchObject({ name: 'say <secret:phrase> now', testId: '<secret:phrase>' });
    for (const shown of [prepared.text, JSON.stringify(projectTree(prepared.tree)), JSON.stringify([...prepared.nodes.values()])]) {
      expect(shown).toContain('<secret:multi>');
      expect(shown).not.toContain(lead.slice(0, 8));
      expect(shown).not.toContain('horse');
    }
  });

  it('redacts an earlier capture again with a secret resolved since, keeping which nodes are leaves', () => {
    const tree = node('n1', {
      role: 'list',
      children: [node('n2', { role: 'listitem', name: 'tok_9f8e7d6c5b4a3210', children: [node('n3', { text: 'tok_9f8e7d6c5b4a3210' })] })],
    });
    const before = new SecretLedger([]);
    const prepared = prepareObservation(observation(tree), { redact: before.redact, redactCut: before.redactCut, maxBytes: 4_096 });
    assert(prepared.kind === 'semantic');
    const after = new SecretLedger([['token', 'tok_9f8e7d6c5b4a3210']]);
    const again = redactNodesAgain(prepared.nodes, { redact: after.redact, redactCut: after.redactCut });
    expect(again.get('n2')).toMatchObject({ name: '<secret:token>', children: [{ text: '<secret:token>' }] });
    expect(again.get('n2')?.children?.[0]).toBe(again.get('n3'));
    expect(again.get('n3')?.children).toBeUndefined();
    expect(JSON.stringify([...again.values()])).not.toContain('tok_9f8e7d6c5b4a3210');
  });
});

describe('observation truncation and byte budget', () => {
  it('distinguishes engine truncation from byte-budget truncation, with byte cut taking precedence', () => {
    const small = node('n1', { role: 'document', children: [node('n2', { role: 'button', name: 'One' })] });
    const engineCut = prepareObservation({ ...observation(small), truncated: true }, { redact: NO_REDACT, redactCut: NO_REDACT, maxBytes: 4_096 });
    assert(engineCut.kind === 'semantic');
    expect(engineCut.truncated).toBe(true);
    expect(engineCut.text.split('\n')).toEqual([
      '#n1 document',
      ' #n2 button "One"',
      '[observation truncated: the engine stopped listing nodes at its limit]',
    ]);
    expect(engineCut.bytes).toBe(Buffer.byteLength(engineCut.text));

    const many = Array.from({ length: 200 }, (_, index) => node(`c${index}`, { role: 'button', name: `Button ${index}` }));
    const bothCut = prepareObservation(
      { ...observation(node('n1', { role: 'document', children: many })), truncated: true },
      { redact: NO_REDACT, redactCut: NO_REDACT, maxBytes: 256 },
    );
    assert(bothCut.kind === 'semantic');
    expect(bothCut.truncated).toBe(true);
    expect(bothCut.bytes).toBeLessThanOrEqual(256);
    expect(bothCut.text.endsWith('[observation truncated at the resolved observation byte limit]')).toBe(true);
    expect(bothCut.text).not.toContain('engine stopped');
  });

  it('never exceeds the UTF-8 byte budget, including truncation markers, while keeping the root and full node index', () => {
    const multibyte = node('root', { role: 'document', children: [node('link', { role: 'link', name: '東京🧭'.repeat(12) })] });
    for (const truncated of [false, true]) {
      for (const maxBytes of [128, 512]) {
        const prepared = prepareObservation({ ...observation(multibyte), truncated }, { redact: NO_REDACT, redactCut: NO_REDACT, maxBytes });
        assert(prepared.kind === 'semantic');
        expect(prepared.bytes).toBe(Buffer.byteLength(prepared.text));
        expect(prepared.bytes).toBeLessThanOrEqual(maxBytes);
        expect(prepared.text.includes('東京')).toBe(maxBytes === 512);
        expect(prepared.truncated).toBe(truncated || maxBytes === 128);
      }
    }

    const children = Array.from({ length: 400 }, (_, index) => node(`c${index}`, { role: 'button', name: `Button number ${index}` }));
    for (const maxBytes of [200, 512, 2_048, 4_096]) {
      const prepared = prepareObservation(observation(node('n1', { role: 'document', children })), { redact: NO_REDACT, redactCut: NO_REDACT, maxBytes });
      assert(prepared.kind === 'semantic');
      expect(prepared.bytes).toBeLessThanOrEqual(maxBytes);
      expect(prepared.truncated).toBe(true);
      expect(prepared.text.startsWith('#n1 document')).toBe(true);
      expect(prepared.text).toContain('[observation truncated');
      expect(prepared.nodes.size).toBe(401);
    }
  });
});

describe('disambiguating attributes', () => {
  it('renders test IDs, hrefs, and unnamed placeholders for the model', () => {
    const tree = node('n1', {
      children: [
        node('n2', { role: 'link', name: 'About', attributes: { href: 'https://app.test/about' } }),
        node('n3', { role: 'listitem', text: 'Alpha', testId: 'item' }),
        node('n4', { role: 'textbox', attributes: { placeholder: 'you@example.test' } }),
        node('n5', { role: 'textbox', name: 'Email', attributes: { placeholder: 'ignored' } }),
      ],
    });
    const lines = prepareObservation(observation(tree), { redact: NO_REDACT, redactCut: NO_REDACT, maxBytes: 4_096 }).text.split('\n');
    expect(lines.slice(1)).toEqual([
      ' #n2 link "About" href="https://app.test/about"',
      ' #n3 listitem text="Alpha" testid="item"',
      ' #n4 textbox placeholder="you@example.test"',
      ' #n5 textbox "Email"',
    ]);
  });

  it('normalizes same-origin link targets to paths, keeps double-slash and off-origin URLs whole, and bounds length without splitting surrogate pairs', () => {
    const long = `https://cdn.example.test/${'a'.repeat(300)}`;
    const emojiHref = `https://cdn.example.test/${'a'.repeat(230)}😀tail`;
    const appPath = `/${'p'.repeat(240)}`;
    const appLong = `/${'q'.repeat(300)}`;
    const tree = node('n1', {
      children: [
        node('n2', { role: 'link', name: 'Project', attributes: { href: 'http://127.0.0.1:3100/dashboard/projects/42?a=1#h' } }),
        node('n3', { role: 'link', name: 'Docs', attributes: { href: 'https://docs.example.test/guides/setup' } }),
        node('n4', { role: 'link', name: 'Lookalike', attributes: { href: 'http://127.0.0.1:31000/x' } }),
        node('n5', { role: 'link', name: 'Doubled', attributes: { href: 'http://127.0.0.1:3100//settings' } }),
        node('n6', { role: 'link', name: 'Asset', attributes: { href: long } }),
        node('n7', { role: 'link', name: 'Emoji', attributes: { href: emojiHref } }),
        node('n8', { role: 'link', name: 'Fits', attributes: { href: `http://127.0.0.1:3100${appPath}` } }),
        node('n9', { role: 'link', name: 'LongApp', attributes: { href: `http://127.0.0.1:3100${appLong}` } }),
      ],
    });
    const prepared = prepareObservation(
      { ...observation(tree), location: 'https://github.com/login' },
      { redact: NO_REDACT, redactCut: NO_REDACT, maxBytes: 8_192, appOrigin: 'http://127.0.0.1:3100' },
    );
    assert(prepared.kind === 'semantic');
    const lines = prepared.text.split('\n').slice(1);
    expect(lines).toEqual([
      ' #n2 link "Project" href="/dashboard/projects/42?a=1#h"',
      ' #n3 link "Docs" href="https://docs.example.test/guides/setup"',
      ' #n4 link "Lookalike" href="http://127.0.0.1:31000/x"',
      ' #n5 link "Doubled" href="http://127.0.0.1:3100//settings"',
      ` #n6 link "Asset" href="${long.slice(0, 256)}…"`,
      ` #n7 link "Emoji" href="${emojiHref.slice(0, 255)}…"`,
      ` #n8 link "Fits" href="${appPath}"`,
      ` #n9 link "LongApp" href="${appLong.slice(0, 256)}…"`,
    ]);
    const projectedHrefs = projectTree(prepared.tree, 'http://127.0.0.1:3100').children?.map((child) => child.attributes?.['href']);
    expect(projectedHrefs?.[3]).toBe('http://127.0.0.1:3100//settings');
    expect(projectedHrefs?.[5]).toBe(`${emojiHref.slice(0, 255)}…`);
    expect(projectedHrefs?.[6]).toBe(`http://127.0.0.1:3100${appPath}`);
    expect(projectedHrefs?.[7]).toBe(`http://127.0.0.1:3100${appLong.slice(0, 256)}…`);
    const unconfigured = prepareObservation(
      { ...observation(node('n1', { role: 'link', name: 'Back', attributes: { href: 'https://app.test/settings' } })), location: 'https://app.test/' },
      { redact: NO_REDACT, redactCut: NO_REDACT, maxBytes: 4_096 },
    );
    expect(unconfigured.text).toContain('href="https://app.test/settings"');
  });

  it('redacts a secret in a link target before cutting it, so no part of it survives the cut', () => {
    const ledger = new SecretLedger([['token', 'tok-0123456789']]);
    const path = `/${'p'.repeat(250)}/tok-0123456789`;
    const text = prepareObservation(
      observation(node('n1', { role: 'link', name: 'Magic', attributes: { href: `https://app.test${path}` } })),
      { redact: ledger.redact, redactCut: ledger.redactCut, maxBytes: 4_096, appOrigin: 'https://app.test' },
    ).text;
    expect(text).toBe(`#n1 link "Magic" href="${ledger.redact(path).slice(0, 256)}…"`);
    expect(text).not.toContain('tok-');
  });

  it('renders focused field selections verbatim (including lone spaces) and never for secure fields', () => {
    const tree = node('n1', {
      children: [
        node('n2', { role: 'textbox', value: 'release approved', selection: 'approved', states: { focused: true } }),
        node('n3', { role: 'textbox', value: 'two\nlines', selection: 'two\nli', states: { focused: true } }),
        node('n4', { role: 'textbox', name: 'Password', value: 'hunter2', selection: 'hunter2', states: { focused: true, secure: true } }),
        node('n5', { role: 'textbox', value: 'caret only', selection: '' }),
        node('n6', { role: 'textbox', value: 'alpha beta', selection: ' ', states: { focused: true } }),
      ],
    });
    const lines = prepareObservation(observation(tree), { redact: NO_REDACT, redactCut: NO_REDACT, maxBytes: 4_096 }).text.split('\n');
    expect(lines.slice(1)).toEqual([
      ' #n2 textbox value="release approved" selection="approved" [focused]',
      ' #n3 textbox value="two\\nlines" selection="two\\nli" [focused]',
      ' #n4 textbox "Password" value=<secure> [focused secure]',
      ' #n5 textbox value="caret only"',
      ' #n6 textbox value="alpha beta" selection=" " [focused]',
    ]);
  });

  it('withholds selection whenever a field holds a registered secret or was cut and may hide one', () => {
    const secret = 'plain-secret-Kq7ZrT2mWx9pLd4sNv8bHc3jFg6yQa1eUo5iRk0tYw2zXn7u';
    const fragment = secret.slice(5, 45);
    const filler = 'lorem ipsum. '.repeat(50);
    const cut = (tail: string): string => `${filler.slice(0, OBSERVED_TEXT_LIMIT - tail.length)}${tail}`;
    const tree = node('n1', {
      children: [
        node('n2', { role: 'textbox', name: 'Token', value: secret, selection: fragment, states: { focused: true } }),
        node('n3', { role: 'textbox', name: 'Note', value: 'release approved', selection: 'approved' }),
        node('n4', { role: 'textbox', name: 'Rich', text: `key ${secret}`, selection: fragment }),
        node('n5', { role: 'textbox', value: cut(secret.slice(0, 30)), selection: secret.slice(5, 25) }),
        node('n6', { role: 'textbox', value: cut(''), selection: secret.slice(5, 45) }),
        node('n7', { role: 'textbox', value: cut(''), selection: 'ipsum' }),
      ],
    });
    const ledger = new SecretLedger([['member', secret]]);
    const prepared = prepareObservation(observation(tree), { redact: ledger.redact, redactCut: ledger.redactCut, maxBytes: 8_192 });
    assert(prepared.kind === 'semantic');

    expect(prepared.text).toContain('value="<secret:member>" [focused]');
    expect(prepared.text).toContain('text="key <secret:member>"');
    expect(prepared.nodes.get('n2')?.selection).toBeUndefined();
    expect(prepared.nodes.get('n4')?.selection).toBeUndefined();
    expect(prepared.nodes.get('n5')?.selection).toBeUndefined();
    expect(prepared.nodes.get('n6')?.selection).toBeUndefined();
    expect(prepared.nodes.get('n3')?.selection).toBe('approved');
    expect(prepared.nodes.get('n7')?.selection).toBe('ipsum');
    for (const shown of [prepared.text, JSON.stringify(projectTree(prepared.tree))]) {
      expect(shown).not.toContain(fragment);
      expect(shown).not.toContain(secret.slice(13, 25));
    }
  });
});

describe('observationShape', () => {
  const shapeOf = (text: string): string | undefined =>
    observationShape({ text } as unknown as Parameters<typeof observationShape>[0]);

  it('ignores node ids, focus, and ticking clocks while noticing state, text, and structure changes', () => {
    expect(shapeOf('#n1 button "Save"\n  #n2 link "Home"')).toBe(shapeOf('#n9 button "Save"\n  #n7 link "Home"'));
    expect(shapeOf('#n1 textbox "Email" [focused]')).toBe(shapeOf('#n1 textbox "Email"'));
    expect(shapeOf('#n1 checkbox "Terms" [checked focused]')).toBe(shapeOf('#n1 checkbox "Terms" [checked]'));
    expect(shapeOf('#n1 status "Elapsed 00:12"')).toBe(shapeOf('#n1 status "Elapsed 00:13"'));
    expect(shapeOf('#n1 text "12:05:59"')).toBe(shapeOf('#n1 text "12:06:00"'));
    expect(shapeOf('#n1 text "5:42pm"')).toBe(shapeOf('#n1 text "5:43pm"'));

    expect(shapeOf('#n1 text "5:42am"')).not.toBe(shapeOf('#n1 text "5:42pm"'));
    expect(shapeOf('#n1 status "Items 12"')).not.toBe(shapeOf('#n1 status "Items 13"'));
    expect(shapeOf('#n1 checkbox "Terms" [checked]')).not.toBe(shapeOf('#n1 checkbox "Terms"'));
    expect(shapeOf('#n1 button "Save" [disabled]')).not.toBe(shapeOf('#n1 button "Save"'));
    expect(shapeOf('#n1 status "Loading"')).not.toBe(shapeOf('#n1 status "Ready"'));
    expect(shapeOf('#n1 list\n  #n2 listitem "A"')).not.toBe(shapeOf('#n1 list\n  #n2 listitem "A"\n  #n3 listitem "B"'));
  });

  it('is shaped by pixels when a capture carries them, so a canvas redraw counts as changed', () => {
    const withPixels = (data: number[]) =>
      observationShape({
        text: '#n1 document "Map"',
        pixels: { data: new Uint8Array(data), mediaType: 'image/png', width: 2, height: 1, scale: 1 },
      } as unknown as Parameters<typeof observationShape>[0]);
    expect(withPixels([1, 2, 3])).toBe(withPixels([1, 2, 3]));
    expect(withPixels([1, 2, 3])).not.toBe(withPixels([1, 2, 4]));
    expect(withPixels([1, 2, 3])).not.toBe(shapeOf('#n1 document "Map"'));
  });
});

describe('projectTree', () => {
  it('renders a redacted tree with no secure value, no secret-bearing selection, and no selector', () => {
    const redact = (text: string): string => text.replaceAll('hunter2', '<password>');
    const tree = node('root', {
      role: 'document',
      children: [
        node('n1', {
          role: 'textbox',
          name: 'Password',
          value: 'hunter2',
          selection: 'hunter2',
          states: { secure: true, focused: true },
          selector: 'input[name=password]',
        }),
        node('n3', { role: 'textbox', value: 'hunter2 stays', selection: 'hunter2' }),
        node('n2', {
          role: 'link',
          name: 'hunter2 profile',
          text: 'see hunter2',
          attributes: { href: '/u/hunter2' },
          rect: { x: 1, y: 2, width: 3, height: 4 },
        }),
      ],
    });
    const projected = projectTree(redactNode(tree, { redact, redactCut: redact }));
    expect(projected).toEqual({
      id: 'root',
      role: 'document',
      children: [
        { id: 'n1', role: 'textbox', name: 'Password', states: { secure: true, focused: true } },
        { id: 'n3', role: 'textbox', value: '<password> stays' },
        {
          id: 'n2',
          role: 'link',
          name: '<password> profile',
          text: 'see <password>',
          attributes: { href: '/u/<password>' },
          rect: { x: 1, y: 2, width: 3, height: 4 },
        },
      ],
    });
    expect(JSON.stringify(projected)).not.toContain('selector');
    expect(JSON.stringify(projected)).not.toContain('hunter2');
  });
});

describe('settleObservation', () => {
  const clock = { remainingMs: () => 60_000, signal: new AbortController().signal };
  const fast = { pollMs: 5, stableWaitMs: 30 };
  const leaving = () => ({ shape: 'old', deadlineMs: Date.now() + 150 });

  function scripted(values: readonly string[]): { capture: () => Promise<string>; calls: () => number } {
    let index = 0;
    return {
      capture: () => Promise.resolve(values[Math.min(index++, values.length - 1)]!),
      calls: () => index,
    };
  }

  async function settle(
    capture: () => Promise<string>,
    options: () => Parameters<typeof settleObservation<string>>[3],
  ): Promise<{ readonly value: string; readonly elapsedMs: number }> {
    vi.useFakeTimers();
    try {
      const started = Date.now();
      const pending = settleObservation(capture, (value) => value, clock, options());
      await vi.runAllTimersAsync();
      return { value: await pending, elapsedMs: Date.now() - started };
    } finally {
      vi.useRealTimers();
    }
  }

  it('settles on stability without changedFrom, honors settledWhen, and returns unshaped evidence at once', async () => {
    let unshapedCalls = 0;
    const unshaped = await settleObservation(
      async () => {
        unshapedCalls += 1;
        return { kind: 'pixels' };
      },
      () => undefined,
      clock,
      { stableWaitMs: 30 },
    );
    expect(unshaped.kind).toBe('pixels');
    expect(unshapedCalls).toBe(1);

    const stable = scripted(['a', 'b', 'b']);
    expect((await settle(stable.capture, () => fast)).value).toBe('b');
    expect(stable.calls()).toBe(3);

    const empty = scripted(['', '', 'new']);
    expect((await settle(empty.capture, () => ({ ...fast, transitional: (v) => v === '' }))).value).toBe('');
    expect(empty.calls()).toBe(2);

    const vouched = scripted(['a', 'b', 'b']);
    expect((await settle(vouched.capture, () => ({ ...fast, settledWhen: () => true }))).value).toBe('a');
    expect(vouched.calls()).toBe(1);

    const declined = scripted(['a', 'b', 'b']);
    expect((await settle(declined.capture, () => ({ ...fast, settledWhen: () => false }))).value).toBe('b');
    expect(declined.calls()).toBe(3);
  });

  it('waits to leave the pre-action shape before settling or checking settledWhen, and treats expired unchanged captures as held', async () => {
    const moved = scripted(['old', 'old', 'old', 'new', 'new', 'new']);
    expect((await settle(moved.capture, () => ({ ...fast, changedFrom: leaving() }))).value).toBe('new');

    const asked: string[] = [];
    const vouched = scripted(['old', 'old', 'new', 'new']);
    expect(
      (await settle(vouched.capture, () => ({
        ...fast,
        changedFrom: leaving(),
        settledWhen: (v) => {
          asked.push(v);
          return true;
        },
      }))).value,
    ).toBe('new');
    expect(asked).toEqual(['new']);

    let slowCaptures = 0;
    const unchanged = await settle(
      async () => {
        slowCaptures += 1;
        await new Promise((resolve) => setTimeout(resolve, 400));
        return 'old';
      },
      () => ({ changedFrom: { shape: 'old', deadlineMs: Date.now() + 500 }, stableWaitMs: 1_000, pollMs: 100 }),
    );
    expect(unchanged.value).toBe('old');
    expect(unchanged.elapsedMs).toBe(900);
    expect(slowCaptures).toBe(2);
  });

  it('never settles on transitional captures during or after a pending action, and keeps a fresh stability check when the action window expired', async () => {
    const duringWait = scripted(['old', '', '', '', 'new', 'new']);
    expect(
      (await settle(duringWait.capture, () => ({
        changedFrom: { shape: 'old', deadlineMs: Date.now() + 150 },
        transitional: (value) => value === '',
        stableWaitMs: 1_000,
        pollMs: 100,
      }))).value,
    ).toBe('new');
    expect(duringWait.calls()).toBe(6);

    const expiredChanged = scripted(['old', 'new', 'new']);
    const afterExpiry = await settle(expiredChanged.capture, () => ({
      changedFrom: { shape: 'old', deadlineMs: Date.now() - 1 },
      stableWaitMs: 1_000,
      pollMs: 100,
    }));
    expect(afterExpiry.value).toBe('new');
    expect(afterExpiry.elapsedMs).toBe(200);
    expect(expiredChanged.calls()).toBe(3);

    const expiredEmpty = scripted(['', '', 'new', 'new']);
    const afterEmpty = await settle(expiredEmpty.capture, () => ({
      changedFrom: { shape: 'old', deadlineMs: Date.now() - 1 },
      transitional: (value) => value === '',
      stableWaitMs: 1_000,
      pollMs: 100,
    }));
    expect(afterEmpty.value).toBe('new');
    expect(afterEmpty.elapsedMs).toBe(300);
    expect(expiredEmpty.calls()).toBe(4);
  });

  it('bounds the stability check when navigation stays empty after the action deadline', async () => {
    const source = scripted(['']);
    const result = await settle(source.capture, () => ({
      changedFrom: { shape: 'old', deadlineMs: Date.now() - 1 },
      transitional: (value) => value === '',
      stableWaitMs: 1_000,
      pollMs: 100,
    }));
    expect(result.value).toBe('');
    expect(result.elapsedMs).toBe(1_000);
  });

  it('settles a changed canvas from matching permitted screenshots instead of waiting out both windows', async () => {
    vi.useFakeTimers();
    try {
      const started = Date.now();
      const prepare = (data: number) =>
        prepareObservation(
          {
            ...observation(node('root', { role: 'screen' }), {
              data: new Uint8Array([data]),
              mediaType: 'image/png',
              width: 1,
              height: 1,
              scale: 1,
            }),
          },
          { redact: NO_REDACT, redactCut: NO_REDACT, maxBytes: 4_096 },
        );
      const before = prepare(1);
      const after = prepare(2);
      const capture = vi.fn(async () => after);
      const pending = settleObservation(capture, observationShape, clock, {
        changedFrom: { shape: changeShape(before)!, deadlineMs: started + 2_000 },
        changeShapeOf: changeShape,
        transitional: isTransitionalObservation,
        stableWaitMs: 1_000,
        pollMs: 100,
      });
      await vi.runAllTimersAsync();
      expect(await pending).toBe(after);
      expect(capture).toHaveBeenCalledTimes(2);
      expect(Date.now() - started).toBe(100);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('isTransitionalObservation', () => {
  it('recognizes empty document, screen, and window roots without treating controls or populated trees as empty', () => {
    const prepare = (tree: SemanticNode) =>
      prepareObservation(observation(tree), { redact: NO_REDACT, redactCut: NO_REDACT, maxBytes: 4_096 });
    for (const role of ['document', 'screen', 'window']) {
      expect(isTransitionalObservation(prepare(node('root', { role }))), role).toBe(true);
      expect(isTransitionalObservation(prepare(node('root', { role, children: [node('child', { role: 'text', text: 'Ready' })] }))), role).toBe(false);
    }
    expect(isTransitionalObservation(prepare(node('root', { role: 'button', name: 'Continue' })))).toBe(false);
    expect(isTransitionalObservation(prepare(node('root', { role: 'textbox', name: 'Password', states: { secure: true } })))).toBe(false);
  });
});

describe('interactiveNodeCount', () => {
  it('counts the listed nodes the model could act on by id', () => {
    const lines = (...items: string[]) => ({ text: items.join('\n') });
    expect(
      interactiveNodeCount(
        lines('#n1 document "Home"', ' #n2 heading "Welcome"', ' #n3 button "Increment"', ' #n4 status "Counter" text="0"', ' #n5 link "About"', ' #n6 textbox "Email"'),
      ),
    ).toBe(3);
    expect(interactiveNodeCount(lines('#n1 document "Canvas"', ' #n2 heading "Map"', ' #n3 status "Picked"'))).toBe(0);
  });
});
