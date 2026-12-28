import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const HARNESS_ROOT = path.resolve(import.meta.dirname, '../..');
const SNAPSHOTS = path.join(HARNESS_ROOT, 'packages/mobile/tests/fixtures/snapshots');

function load(root, relative) {
  return import(pathToFileURL(path.join(root, relative)).href);
}

function snapshot(platform, scenario) {
  return JSON.parse(readFileSync(path.join(SNAPSHOTS, platform, `${scenario}.json`), 'utf8'));
}

const SECRETS = [
  ['password', 'correct horse/battery"staple'],
  ['apiKey', 'sk-live+4f9a/8b7c=6d5e4f3a'],
  ['otp', '482913'],
];

function spellings(value) {
  return [value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value)];
}

function screenText() {
  const lines = [];
  for (const platform of ['android', 'ios']) {
    const dir = path.join(SNAPSHOTS, platform);
    for (const file of readdirSync(dir).filter((name) => name.endsWith('.tree.txt')).toSorted()) {
      lines.push(...readFileSync(path.join(dir, file), 'utf8').split('\n'));
    }
  }
  const plants = SECRETS.flatMap(([, value]) => {
    const [raw, json, url] = spellings(value);
    return [`textbox "Password" value=${raw}`, `text "${json}"`, `link "https://example.test/cb?token=${url}"`];
  });
  const step = Math.floor(lines.length / (plants.length + 1));
  plants.forEach((line, index) => lines.splice((index + 1) * step, 0, line));
  return lines.join('\n');
}

function checkRedacted(result) {
  assert.equal(typeof result, 'string');
  for (const [name, value] of SECRETS) {
    for (const spelling of spellings(value)) assert(!result.includes(spelling), `${name} survived redaction as ${JSON.stringify(spelling)}`);
    const markers = result.split(`<secret:${name}>`).length - 1;
    assert(markers >= spellings(value).length, `${name} left ${markers} markers for ${spellings(value).length} plants`);
  }
}

function catalogTree(count) {
  let next = 0;
  const node = (fields, children) => ({
    ref: { id: `n${(next += 1)}`, revision: 'r1' },
    ...fields,
    ...(children === undefined ? {} : { children }),
  });
  const cards = [];
  for (let i = 0; i < count; i += 1) {
    cards.push(
      node({ role: 'listitem', name: `Product ${i}` }, [
        node({ role: 'heading', name: `Product ${i}`, level: 2 }),
        node({ role: 'text', name: `$${(i * 7) % 100}.99`, text: `$${(i * 7) % 100}.99` }),
        node({ role: 'button', name: `Add Product ${i} to cart`, testId: `add-${i}` }),
        node({ role: 'button', name: 'Details', ...(i % 5 === 0 ? { states: { disabled: true } } : {}) }),
      ]),
    );
  }
  return [
    node({ role: 'main', name: 'Catalog' }, [
      node({ role: 'navigation', name: 'Primary' }, [
        node({ role: 'link', name: 'Home' }),
        node({ role: 'link', name: 'Cart' }),
      ]),
      node({ role: 'list', name: 'Products' }, cards),
    ]),
  ];
}

const text = (value, exact = true) => ({ kind: 'string', value, exact });

export const CASES = [
  {
    name: 'redact/screen-text',
    description: 'SecretLedger.redact over 50 KB of screen text with three secrets',
    warmup: 600,
    iterations: 600,
    async load(root) {
      const { SecretLedger } = await load(root, 'packages/core/dist/internal/redact.js');
      const ledger = new SecretLedger(SECRETS);
      const input = screenText();
      return { run: () => ledger.redact(input), check: checkRedacted };
    },
  },
  {
    name: 'redact/stream',
    description: 'StreamRedactor over the same text in 256-character writes, with an already-redacted marker on every 20th line',
    warmup: 100,
    iterations: 100,
    async load(root) {
      const { SecretLedger, StreamRedactor } = await load(root, 'packages/core/dist/internal/redact.js');
      const ledger = new SecretLedger(SECRETS);
      const input = screenText()
        .split('\n')
        .map((line, index) => (index % 20 === 0 ? `<secret:apiKey> ${line}` : line))
        .join('\n');
      const writes = [];
      for (let at = 0; at < input.length; at += 256) writes.push(input.slice(at, at + 256));
      return {
        run: () => {
          const stream = new StreamRedactor(ledger);
          let out = '';
          for (const write of writes) out += stream.push(write);
          return out + stream.flush();
        },
        check: checkRedacted,
      };
    },
  },
  {
    name: 'cache/relocate-shared-values',
    description: 'Relocate a recorded textbox among 1,000 fields with different labels and the same value',
    warmup: 10,
    iterations: 20,
    async load(root) {
      const { relocateDescriptor } = await load(root, 'packages/core/dist/cache/relocate.js');
      const fields = Array.from({ length: 1_000 }, (_, i) => {
        const id = String(i);
        return [id, { ref: { id, revision: 'r' }, role: 'textbox', name: `Billing ${i}`, value: '0' }];
      });
      const target = { role: 'textbox', name: 'Billing 731' };
      return {
        run: () => relocateDescriptor(target, new Map(fields)),
        check: (result) => assert.deepEqual(result, { kind: 'found', id: '731' }),
      };
    },
  },
  {
    name: 'locate/catalog',
    description: 'resolveExpression: a role, a text, and a filtered query over a 400-card tree',
    warmup: 15,
    iterations: 15,
    async load(root) {
      const { resolveExpression } = await load(root, 'packages/core/dist/engine/index.js');
      const tree = catalogTree(400);
      const expressions = [
        { kind: 'query', query: { kind: 'role', value: text('button'), name: text('Add Product 317 to cart') } },
        { kind: 'query', query: { kind: 'text', value: text('product 25', false) } },
        {
          kind: 'index',
          index: 'first',
          source: {
            kind: 'filter',
            source: { kind: 'query', query: { kind: 'role', value: text('listitem') } },
            hasText: text('$43.99', false),
            has: { kind: 'query', query: { kind: 'role', value: text('button'), states: { disabled: false } } },
          },
        },
      ];
      return {
        run: () => expressions.map((expression) => resolveExpression(expression, tree).length),
        check: (counts) => assert.deepEqual(counts, [1, 22, 1]),
      };
    },
  },
  {
    name: 'mobile/row-queries',
    description: 'Resolve echoed labels, scoped text and a descendant filter over 400 mobile rows',
    warmup: 10,
    iterations: 15,
    async load(root) {
      const { projectSnapshot } = await load(root, 'packages/mobile/dist/nodes.js');
      const { resolveExpression } = await load(root, 'packages/mobile/dist/locate.js');
      const rows = Array.from({ length: 400 }, (_, i) => [
        { index: 2 * i, type: 'Cell', label: 'Details' },
        { index: 2 * i + 1, parentIndex: 2 * i, type: 'StaticText', label: 'Details' },
      ]);
      let id = 0;
      const { index } = projectSnapshot(rows.flat(), { mintId: () => String(++id) });
      const cells = { kind: 'query', query: { kind: 'role', value: text('listitem') } };
      const expressions = [
        { kind: 'query', query: { kind: 'label', value: text('Details') } },
        { kind: 'query', query: { kind: 'role', value: text('text') }, scope: cells },
        { kind: 'filter', source: cells, hasText: text('Sold out') },
      ];
      return {
        run: () => expressions.map((expression) => resolveExpression(expression, index, 'ios').length),
        check: (counts) => assert.deepEqual(counts, [400, 400, 0]),
      };
    },
  },
  {
    name: 'mobile/project-snapshot',
    description: 'projectSnapshot of every captured Android and iOS screen of the mobile benchmark',
    warmup: 4,
    iterations: 8,
    async load(root) {
      const { keyboardBand, projectSnapshot } = await load(root, 'packages/mobile/dist/nodes.js');
      const captures = ['android', 'ios'].flatMap((platform) =>
        readdirSync(path.join(SNAPSHOTS, platform))
          .filter((name) => name.endsWith('.json'))
          .toSorted()
          .map((name) => snapshot(platform, name.slice(0, -'.json'.length))),
      );
      const project = (capture) => {
        let counter = 0;
        return projectSnapshot(capture.nodes, {
          mintId: () => `n${(counter += 1)}`,
          viewport: capture.viewport,
          keyboard: keyboardBand(capture.nodes, capture.keyboard, capture.viewport),
        }).index.length;
      };
      return {
        run: () => captures.map(project),
        check: (counts) => {
          assert.equal(counts.length, captures.length);
          for (const count of counts) assert(count > 0, 'a capture projected no nodes');
        },
      };
    },
  },
];
