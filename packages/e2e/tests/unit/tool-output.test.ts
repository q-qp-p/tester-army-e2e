import { describe, expect, it } from 'vitest';
import { boundToolOutput, boundToolResult, MAX_TOOL_OUTPUT_BYTES, MAX_TOOL_OUTPUT_LINES, toolOutputTexts, modelOutputEvidence } from '@e2e-dev/core/lib/agent/tool-output';

/** The whole returned text, notice included, must fit the advertised limits. */
function expectWithinLimits(text: string, maxLines = MAX_TOOL_OUTPUT_LINES, maxBytes = MAX_TOOL_OUTPUT_BYTES): void {
  expect(text.split('\n').length).toBeLessThanOrEqual(maxLines);
  expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(maxBytes);
}

describe('boundToolOutput', () => {
  it('passes a result within both limits through untouched', () => {
    const text = Array.from({ length: 10 }, (_, i) => `line ${String(i)}`).join('\n');
    expect(boundToolOutput(text)).toEqual({ text, truncated: false, totalLines: 10, totalBytes: text.length });
  });

  it('cuts on the line limit without splitting a line and says what is missing', () => {
    const text = Array.from({ length: MAX_TOOL_OUTPUT_LINES + 100 }, (_, i) => `line ${String(i)}`).join('\n');
    const bound = boundToolOutput(text);
    expect(bound.truncated).toBe(true);
    expect(bound.by).toBe('lines');
    expectWithinLimits(bound.text);
    const lines = bound.text.split('\n');
    expect(lines).toHaveLength(MAX_TOOL_OUTPUT_LINES);
    expect(lines[MAX_TOOL_OUTPUT_LINES - 2]).toBe(`line ${String(MAX_TOOL_OUTPUT_LINES - 2)}`);
    expect(lines.at(-1)).toMatch(/^\[tool output truncated: showing 399 of 500 lines, .* the lines limit was reached\./);
  });

  it('cuts on the byte limit first when the lines are long', () => {
    const text = Array.from({ length: 50 }, () => 'y'.repeat(1000)).join('\n');
    const bound = boundToolOutput(text);
    expect(bound.by).toBe('bytes');
    expectWithinLimits(bound.text);
    const lines = bound.text.split('\n');
    expect(lines).toHaveLength(17);
    expect(lines.slice(0, 16).every((line) => line === 'y'.repeat(1000))).toBe(true);
    expect(lines.at(-1)).toContain('showing 16 of 50 lines');
  });

  it('keeps the head of a single line that is longer than the whole budget', () => {
    const bound = boundToolOutput('z'.repeat(40_000), { maxLines: 10, maxBytes: 1024 });
    expect(bound.truncated).toBe(true);
    expectWithinLimits(bound.text, 10, 1024);
    expect(bound.text.startsWith('z'.repeat(768))).toBe(true);
    expect(bound.text).toContain('showing 1 of 1 lines, 768 B of 39.1 KB');
  });

  it('counts bytes, not characters, for multi-byte text and never cuts inside a character', () => {
    const bound = boundToolOutput('ż'.repeat(600), { maxLines: 10, maxBytes: 1024 });
    expect(bound.truncated).toBe(true);
    expect(bound.totalBytes).toBe(1200);
    expectWithinLimits(bound.text, 10, 1024);
    expect(bound.text).not.toContain('�');
  });
});

describe('boundToolResult', () => {
  it('keeps a structured result that fits as it is', () => {
    const result = { rows: [{ id: 1, name: 'Ada' }] };
    expect(boundToolResult(result)).toBe(result);
  });

  it('sends a structured result past the byte limit as its JSON, cut to the byte limit and not short of it', () => {
    const result = { rows: Array.from({ length: 2_000 }, (_, id) => ({ id, name: `row ${String(id)}` })) };
    const bound = boundToolResult(result);
    expect(typeof bound).toBe('string');
    expectWithinLimits(bound as string);
    expect(bound as string).toMatch(/^\{"rows":\[\{"id":0,"name":"row 0"\}/);
    expect(bound as string).toContain('[tool output truncated:');
    expect(Buffer.byteLength(bound as string, 'utf8')).toBeGreaterThan(MAX_TOOL_OUTPUT_BYTES - 512);
  });
});

describe('toolOutputTexts', () => {
  it('lists strings, finite numbers, and what toJSON spells, as the model reads them', () => {
    const output = { id: 'TK-1', count: 3, at: new Date('2026-01-02T03:04:05.000Z'), skip: [true, null, undefined, Number.NaN, ''], nested: { url: new URL('https://e2e.com/a') } };
    expect(toolOutputTexts(output, 100)).toEqual({ texts: ['TK-1', '3', '2026-01-02T03:04:05.000Z', 'https://e2e.com/a'], truncated: false });
    expect(toolOutputTexts('plain', 100)).toEqual({ texts: ['plain'], truncated: false });
    expect(toolOutputTexts(undefined, 100)).toEqual({ texts: [], truncated: false });
  });

  it('lists an object key with a digit in it, and neither a worded key nor an array index', () => {
    expect(toolOutputTexts({ 'TK-7': 'open', status: 'ok', rows: ['a', 'b'] }, 100).texts).toEqual(['TK-7', 'open', 'ok', 'a', 'b']);
    expect(toolOutputTexts({ 'TK-8': undefined, 'TK-9': () => 'x', 'TK-10': Symbol('x'), 'TK-11': null }, 100).texts).toEqual(['TK-11']);
  });

  it('stops at the limit and says the list is not the whole result', () => {
    expect(toolOutputTexts(['a', 'b', 'c'], 2)).toEqual({ texts: ['a', 'b'], truncated: true });
    expect(toolOutputTexts(['a', 'b'], 2)).toEqual({ texts: ['a', 'b'], truncated: false });
    expect(toolOutputTexts(['a'], 0)).toEqual({ texts: [], truncated: true });
    expect(toolOutputTexts([], 0)).toEqual({ texts: [], truncated: false });
  });

  it('cuts a string past the kept length and says so', () => {
    const { texts, truncated } = toolOutputTexts('x'.repeat(MAX_TOOL_OUTPUT_BYTES + 1), 10);
    expect(texts[0]).toHaveLength(MAX_TOOL_OUTPUT_BYTES);
    expect(truncated).toBe(true);
  });

  it('keeps what it read of a value JSON cannot hold, marked incomplete', () => {
    const cycle: Record<string, unknown> = { id: 'TK-2' };
    cycle['self'] = cycle;
    expect(toolOutputTexts(cycle, 10)).toEqual({ texts: ['TK-2'], truncated: true });
    expect(toolOutputTexts({ id: 'TK-3', big: 1n }, 10)).toEqual({ texts: ['TK-3'], truncated: true });
  });
});

describe('modelOutputEvidence', () => {
  it('keeps the text and JSON the model reads, and no media', () => {
    expect(modelOutputEvidence({ type: 'text', value: 'code TK-1' })).toBe('code TK-1');
    expect(modelOutputEvidence({ type: 'json', value: { id: 'TK-2' } })).toEqual({ id: 'TK-2' });
    expect(modelOutputEvidence({ type: 'content', value: [{ type: 'text', text: 'TK-3' }, { type: 'media', data: 'AAAA', mediaType: 'image/png' }] })).toEqual(['TK-3', undefined]);
    expect(modelOutputEvidence('plain')).toBe('plain');
  });
});
