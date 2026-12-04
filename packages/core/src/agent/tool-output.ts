/**
 * The bound on what a project tool may hand the model in one result. A tool
 * that returns a whole log or API payload would otherwise put it in the
 * transcript for every later turn of the step. Two limits apply, lines and
 * bytes, whichever is reached first; the cut never splits a line, and the
 * notice says exactly how much was left out, so the model can ask for a
 * narrower result instead of guessing at what it did not see.
 */

import { realmSlot } from '../internal/realm-slot.ts';

/** Lines a tool result keeps. */
export const MAX_TOOL_OUTPUT_LINES = 400;

/** Bytes a tool result keeps; screens are bounded separately by the observation budget. */
export const MAX_TOOL_OUTPUT_BYTES = 16 * 1024;

export interface BoundToolOutput {
  readonly text: string;
  readonly truncated: boolean;
  /** Which limit cut the output; undefined when it fit. */
  readonly by?: 'lines' | 'bytes';
  readonly totalLines: number;
  readonly totalBytes: number;
}

/** Bytes and lines set aside for the notice, so the whole result stays inside the limits. */
const NOTICE_RESERVE_BYTES = 256;
const NOTICE_RESERVE_LINES = 1;

/**
 * Cuts a tool result to the limits, with a notice naming what is missing. The
 * cut lands on a line boundary, except for a first line that alone exceeds
 * the byte budget, which keeps its head. The result, notice included, fits the
 * limits it advertises.
 */
export function boundToolOutput(text: string, limits = { maxLines: MAX_TOOL_OUTPUT_LINES, maxBytes: MAX_TOOL_OUTPUT_BYTES }): BoundToolOutput {
  const totalBytes = Buffer.byteLength(text, 'utf8');
  const lines = text.split('\n');
  const totalLines = lines.length;
  if (totalLines <= limits.maxLines && totalBytes <= limits.maxBytes) {
    return { text, truncated: false, totalLines, totalBytes };
  }
  const lineBudget = Math.max(1, limits.maxLines - NOTICE_RESERVE_LINES);
  const byteBudget = Math.max(64, limits.maxBytes - NOTICE_RESERVE_BYTES);
  const kept: string[] = [];
  let bytes = 0;
  let by: 'lines' | 'bytes' = 'lines';
  for (const line of lines) {
    if (kept.length >= lineBudget) break;
    const lineBytes = Buffer.byteLength(line, 'utf8') + (kept.length === 0 ? 0 : 1);
    if (bytes + lineBytes > byteBudget) {
      by = 'bytes';
      break;
    }
    kept.push(line);
    bytes += lineBytes;
  }
  // A first line longer than the whole byte budget keeps nothing of the text;
  // its head is better than an empty result, and the notice still says so.
  if (kept.length === 0) {
    const head = Buffer.from(text, 'utf8').subarray(0, byteBudget).toString('utf8').replace(/�+$/u, '');
    kept.push(head);
    bytes = Buffer.byteLength(head, 'utf8');
  }
  const notice = `[tool output truncated: showing ${String(kept.length)} of ${String(totalLines)} lines, ${formatBytes(bytes)} of ${formatBytes(totalBytes)}; the ${by} limit was reached. Ask for a narrower result if you need the rest.]`;
  return { text: `${kept.join('\n')}\n${notice}`, truncated: true, by, totalLines, totalBytes };
}

/**
 * A project tool's result as the model may read it: text cut by
 * `boundToolOutput`, and a structured result as it is while its JSON fits the
 * byte limit. A larger one is sent as its JSON text, cut to the byte limit
 * with the same notice, since a structured result enters every later turn
 * like text does and the loop's overflow recovery shrinks text only. The JSON
 * is compact, one line, so the line limit never cuts it short of the bytes.
 */
export function boundToolResult(result: unknown): unknown {
  if (typeof result === 'string') return boundToolOutput(result).text;
  const json = JSON.stringify(result);
  if (json === undefined || Buffer.byteLength(json, 'utf8') <= MAX_TOOL_OUTPUT_BYTES) return result;
  return boundToolOutput(json).text;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

/**
 * Where a step keeps what its tools returned (`ObservationFeed.noteToolOutput`),
 * by executor context: the tool loop reports the results of tools that never
 * pass through `budgets.runTool`.
 */
export const toolOutputSinks = realmSlot<(output: unknown) => void>('e2e.tool-output-sink.v1');

/**
 * What the model reads of a tool's `toModelOutput` answer: its text or
 * JSON, and the text parts of a content list. Media is left out, since no
 * typed value is matched against it and its size would cut the evidence.
 */
export function modelOutputEvidence(output: unknown): unknown {
  if (typeof output !== 'object' || output === null) return output;
  const { type, value } = output as { readonly type?: unknown; readonly value?: unknown };
  if (type !== 'content' || !Array.isArray(value)) return value;
  return value.map((part: unknown) => (typeof part === 'object' && part !== null && 'text' in part ? part.text : undefined));
}

/** Characters of one string of a tool result kept as evidence. */
const MAX_TOOL_TEXT_CHARS = MAX_TOOL_OUTPUT_BYTES;

const WALK_FULL = Symbol('tool output walk reached its limit');

/**
 * The strings and numbers a tool result holds as the model reads it, as
 * text: walked by `JSON.stringify`, so a `toJSON` (a URL, a Date) is
 * followed and nothing JSON drops is listed. A key with a digit in it is
 * listed too: a result keyed by id shows the id as a key, while a key like
 * `name` is the tool's wording and would only make the word unreplayable.
 * A key whose value JSON drops is dropped with it.
 * `truncated` says the list is not the whole result: it held more than
 * `limit` texts, a string longer than the kept length, or a value JSON
 * cannot hold (a cycle, a BigInt).
 */
export function toolOutputTexts(value: unknown, limit: number): { readonly texts: readonly string[]; readonly truncated: boolean } {
  const texts: string[] = [];
  let truncated = false;
  const keep = (text: string): void => {
    if (texts.length >= limit) throw WALK_FULL;
    if (text.length > MAX_TOOL_TEXT_CHARS) truncated = true;
    texts.push(text.slice(0, MAX_TOOL_TEXT_CHARS));
  };
  try {
    // A function, for `this`: the holder tells an object's key from an array's index.
    JSON.stringify(value, function (this: unknown, key: string, entry: unknown) {
      const dropped = entry === undefined || typeof entry === 'function' || typeof entry === 'symbol';
      if (/\p{N}/u.test(key) && !Array.isArray(this) && !dropped) keep(key);
      if (typeof entry === 'string' && entry !== '') keep(entry);
      else if (typeof entry === 'number' && Number.isFinite(entry)) keep(String(entry));
      return entry;
    });
  } catch {
    truncated = true;
  }
  return { texts, truncated };
}
