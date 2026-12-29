import type { ModelMessage } from 'ai';
import { sha256Hex } from '../internal/ids.ts';
import { realmSlot } from '../internal/realm-slot.ts';
import { GRAMMAR_TOOL_NAMES } from './action-names.ts';
import { maskClocks } from './observation.ts';
import { reportsScreenChange, toolResultTexts, withoutRefs } from './screen-update.ts';

export interface GuardToolCall {
  readonly toolName: string;
  readonly input: string;
  readonly sawChange?: true;
  readonly result?: string;
}

export interface GuardSeenResult {
  readonly changed: boolean;
  readonly digest: string;
}

export type LoopGuardVerdict =
  | { readonly kind: 'clear' }
  | {
      readonly kind: 'warn' | 'stop';
      readonly reason: string;
      readonly waiting?: boolean;
      readonly varied?: boolean;
      readonly key?: string;
    };

const MAX_CYCLE_PERIOD = 4;

export interface LoopGuardThresholds {
  readonly repeatWarn: number;
  readonly repeatStop: number;
  readonly observeRepeatWarn: number;
  readonly observeRepeatStop: number;
  readonly waitingWarn: number;
  readonly waitingStop: number;
  readonly cycleWarn: number;
  readonly cycleStop: number;
  readonly variedStop: number;
  readonly failureWarn: number;
  readonly failureStop: number;
}

export const DEFAULT_LOOP_GUARD_THRESHOLDS: LoopGuardThresholds = {
  repeatWarn: 3,
  repeatStop: 5,
  observeRepeatWarn: 6,
  observeRepeatStop: 10,
  waitingWarn: 12,
  waitingStop: 20,
  cycleWarn: 2,
  cycleStop: 3,
  variedStop: 12,
  failureWarn: 3,
  failureStop: 5,
};

interface GuardedTool {
  readonly execute?: unknown;
}

const waitingHandler = realmSlot<true>('e2e.agent.waiting-handler.v1');

export function markWaitingTool<T extends GuardedTool>(tool: T): T {
  if (typeof tool.execute === 'function') waitingHandler.set(tool.execute, true);
  return tool;
}

export function waitingToolNames(tools: Readonly<Record<string, GuardedTool>>): ReadonlySet<string> {
  return new Set(
    Object.entries(tools)
      .filter(([, tool]) => typeof tool.execute === 'function' && waitingHandler.get(tool.execute) === true)
      .map(([name]) => name),
  );
}

export function extractGuardCalls(
  messages: readonly ModelMessage[],
  concludeToolName: string,
  waiting: ReadonlySet<string> = new Set(),
  seen: Map<string, GuardSeenResult> = new Map(),
  resultMessages: readonly ModelMessage[] = messages,
): GuardToolCall[] {
  readResults(resultMessages, seen);
  const calls: GuardToolCall[] = [];
  for (const message of messages) {
    if (message.role !== 'assistant' || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type !== 'tool-call' || part.toolName === concludeToolName) continue;
      const result = seen.get(part.toolCallId);
      calls.push({
        toolName: part.toolName,
        input: safeStringify(part.input),
        ...(result?.changed && waiting.has(part.toolName) ? { sawChange: true as const } : {}),
        ...(result ? { result: result.digest } : {}),
      });
    }
  }
  return calls;
}

const INSTANT = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}(?::?\d{2})?)?/gu;
const DURATION = /\b\d+\s*(?:ms|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?)\b/giu;

function maskTicking(text: string): string {
  return maskClocks(text.replace(INSTANT, '#').replace(DURATION, '#'));
}

function readResults(messages: readonly ModelMessage[], seen: Map<string, GuardSeenResult>): void {
  for (const message of messages) {
    if (message.role !== 'tool' || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type !== 'tool-result' || seen.has(part.toolCallId)) continue;
      const { output } = part;
      const text = toolResultTexts(output).join('\n');
      const said = output.type === 'json' || output.type === 'error-json' ? safeStringify(output.value) : text;
      seen.set(part.toolCallId, { changed: reportsScreenChange(text), digest: sha256Hex(maskTicking(withoutRefs(said))) });
    }
  }
}

const WAITING_REASON = 'the screen was looked at several times in a row with no change';
const TICKING_REASON = 'the screen was looked at many times in a row while it kept changing';

export function checkLoopGuards(
  calls: readonly GuardToolCall[],
  thresholds: LoopGuardThresholds = DEFAULT_LOOP_GUARD_THRESHOLDS,
  waiting: ReadonlySet<string> = new Set(),
): LoopGuardVerdict {
  let warning: LoopGuardVerdict | undefined;
  const wait = trailingWait(calls, waiting);
  if (wait.looks >= thresholds.waitingStop) {
    return { kind: 'stop', reason: `the screen was looked at ${String(wait.looks)} times in a row while it kept changing` };
  }
  if (wait.unchanged >= thresholds.observeRepeatStop) {
    return { kind: 'stop', reason: `the screen was looked at ${String(wait.unchanged)} times in a row with no change` };
  }
  const started = calls.length - wait.looks;
  if (wait.unchanged >= thresholds.observeRepeatWarn) {
    warning = { kind: 'warn', reason: WAITING_REASON, waiting: true, key: `wait@${String(calls.length - wait.unchanged)}` };
  } else if (wait.looks >= thresholds.waitingWarn) {
    warning = { kind: 'warn', reason: TICKING_REASON, waiting: true, key: `ticking@${String(started)}` };
  }
  for (let period = 1; period <= MAX_CYCLE_PERIOD; period += 1) {
    if (period <= wait.looks) continue;
    const repeats = trailingRepeats(calls, period);
    const [warnAt, stopAt] = period > 1 ? [thresholds.cycleWarn, thresholds.cycleStop] : [thresholds.repeatWarn, thresholds.repeatStop];
    const looks = calls.slice(-period).some((call) => waiting.has(call.toolName));
    const stale = looks ? repeats : staleRepeats(calls, period, repeats);
    const stuck = describe(calls, period, repeats, looks ? undefined : 'stale');
    if (stale >= stopAt) return { kind: 'stop', reason: stuck };
    if (repeats * period >= thresholds.variedStop) return { kind: 'stop', reason: describe(calls, period, repeats) };
    if (warning !== undefined) continue;
    if (stale >= warnAt) {
      warning = { kind: 'warn', reason: stuck };
    } else if (repeats >= stopAt) {
      warning = { kind: 'warn', reason: describe(calls, period, repeats, 'varied'), varied: true, key: `varied@${String(runStart(calls, period, repeats))}` };
    }
  }
  return warning ?? { kind: 'clear' };
}

function trailingWait(calls: readonly GuardToolCall[], waiting: ReadonlySet<string>): { readonly looks: number; readonly unchanged: number } {
  let looks = 0;
  let unchanged: number | undefined;
  for (let index = calls.length - 1; index >= 0; index -= 1) {
    const call = calls[index]!;
    if (!waiting.has(call.toolName)) break;
    if (call.sawChange === true && unchanged === undefined) unchanged = looks;
    looks += 1;
  }
  return { looks, unchanged: unchanged ?? looks };
}

function sameCall(a: GuardToolCall | undefined, b: GuardToolCall | undefined): boolean {
  return a !== undefined && b !== undefined && a.toolName === b.toolName && a.input === b.input;
}

function trailingRepeats(calls: readonly GuardToolCall[], period: number): number {
  if (calls.length < period) return 0;
  if (period > 1 && isUniformWindow(calls, period)) return 0;
  let repeats = 1;
  for (let offset = period; calls.length - offset - period >= 0; offset += period) {
    let matches = true;
    for (let index = 0; index < period; index += 1) {
      if (!sameCall(calls[calls.length - period + index], calls[calls.length - offset - period + index])) {
        matches = false;
        break;
      }
    }
    if (!matches) break;
    repeats += 1;
  }
  return repeats;
}

function isUniformWindow(calls: readonly GuardToolCall[], period: number): boolean {
  const first = calls[calls.length - period];
  if (first === undefined) return false;
  for (let index = 1; index < period; index += 1) {
    const call = calls[calls.length - period + index];
    if (call === undefined || call.toolName !== first.toolName || call.input !== first.input) {
      return false;
    }
  }
  return true;
}

function staleRepeats(calls: readonly GuardToolCall[], period: number, repeats: number): number {
  const got = new Set<string>();
  let stale = 0;
  for (let start = calls.length - repeats * period; start < calls.length; start += period) {
    const results = calls
      .slice(start, start + period)
      .map((call) => call.result)
      .join('\n');
    stale = got.has(results) ? stale + 1 : 1;
    got.add(results);
  }
  return stale;
}

function runStart(calls: readonly GuardToolCall[], period: number, repeats: number): number {
  let start = calls.length - repeats * period;
  while (start > 0 && sameCall(calls[start - 1], calls[start - 1 + period])) start -= 1;
  return start;
}

const RESULTS = { stale: ' and keeps getting results it already got', varied: ' and did not get the same result each time' } as const;

function describe(calls: readonly GuardToolCall[], period: number, repeats: number, results?: keyof typeof RESULTS): string {
  const names = calls
    .slice(calls.length - period)
    .map((call) => call.toolName)
    .join(', ');
  const outcome = results === undefined ? '' : RESULTS[results];
  return period === 1
    ? `the same "${names}" call with identical input was issued ${repeats} times in a row${outcome}`
    : `the same ${period}-call sequence (${names}) repeated ${repeats} times with identical inputs${outcome}`;
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? 'undefined';
  } catch {
    return String(value);
  }
}

export interface GuardToolResult {
  readonly text: string;
  readonly failed: boolean;
}

export function extractToolResults(messages: readonly ModelMessage[], concludeToolName: string): GuardToolResult[] {
  const results: GuardToolResult[] = [];
  for (const message of messages) {
    if (message.role !== 'tool' || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type !== 'tool-result') continue;
      const output = part.output;
      if (output.type === 'error-text') {
        results.push({ text: output.value, failed: true });
        continue;
      }
      if (part.toolName === concludeToolName) continue;
      const texts = toolResultTexts(output);
      if (texts.length === 0) continue;
      const text = texts.join('\n');
      results.push({ text, failed: isFailedResult(part.toolName, text) });
    }
  }
  return results;
}

export function isFailedResult(toolName: string, text: string): boolean {
  const first = text.split('\n', 1)[0] ?? '';
  if (/^(?:Action |Tool "[^"]*" )failed: /.test(first)) return true;
  return GRAMMAR_TOOL_NAMES.has(toolName) && /^[a-z_]+(?: .*)? failed: /.test(first);
}

export function checkFailureStreak(
  results: readonly GuardToolResult[],
  thresholds: LoopGuardThresholds = DEFAULT_LOOP_GUARD_THRESHOLDS,
): LoopGuardVerdict {
  let streak = 0;
  for (let index = results.length - 1; index >= 0 && results[index]!.failed; index -= 1) streak += 1;
  if (streak >= thresholds.failureStop) {
    return { kind: 'stop', reason: `the last ${String(streak)} actions failed in a row` };
  }
  if (streak >= thresholds.failureWarn) {
    return { kind: 'warn', reason: `the last ${String(streak)} actions failed in a row` };
  }
  return { kind: 'clear' };
}
