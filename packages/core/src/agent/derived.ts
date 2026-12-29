import type { DerivedReason } from '../cache/trace.ts';
import type { SemanticNode } from '../engine/surface.ts';
import { isReadonlyArray } from '../internal/objects.ts';
import type { JsonValue } from '../types.ts';
import { hasWord, normalizeReading } from './reading.ts';

export interface StepEvidence {
  readonly shown?: Iterable<string>;
  readonly pixels?: boolean;
  readonly inputPurpose?: SemanticNode['inputPurpose'] | undefined;
}

export function derivedReason(
  value: string,
  instruction: string,
  params: Readonly<Record<string, JsonValue>> | undefined,
  evidence: StepEvidence = {},
): DerivedReason | undefined {
  const needle = normalizeReading(value);
  if (needle === '') return undefined;
  if (evidence.inputPurpose === 'one-time-code') {
    return [...needle].length > 1 && spellsOutWhole(needle, instruction, params) ? undefined : 'minted-token';
  }
  if (isLiteral(needle, instruction, params)) return undefined;
  if (evidence.pixels === true) return 'pixels';
  return shownReason(needle, evidence.shown ?? []);
}

export function derivedJoinReason(
  joined: string,
  instruction: string,
  params: Readonly<Record<string, JsonValue>> | undefined,
  evidence: Pick<StepEvidence, 'shown'> = {},
): 'whole-node' | 'minted-token' | undefined {
  const needle = normalizeReading(joined);
  if (needle === '' || isLiteral(needle, instruction, params)) return undefined;
  return shownReason(needle, evidence.shown ?? []);
}

function shownReason(needle: string, shown: Iterable<string>): 'whole-node' | 'minted-token' | undefined {
  const dataShaped = isDataShaped(needle);
  let mintedToken = false;
  for (const text of shown) {
    const normalized = normalizeReading(text);
    if (normalized === needle) return 'whole-node';
    if (dataShaped && hasWord(normalized, needle)) mintedToken = true;
  }
  return mintedToken ? 'minted-token' : undefined;
}

function isLiteral(value: string, instruction: string, params: Readonly<Record<string, JsonValue>> | undefined): boolean {
  const needle = normalizeReading(value);
  return normalizeReading(instruction).includes(needle) || paramStrings(params).some((text) => normalizeReading(text).includes(needle));
}

function spellsOutWhole(needle: string, instruction: string, params: Readonly<Record<string, JsonValue>> | undefined): boolean {
  return hasWord(normalizeReading(instruction), needle) || paramStrings(params).some((text) => normalizeReading(text) === needle);
}

function isDataShaped(needle: string): boolean {
  return !/\s/u.test(needle) && /\p{N}/u.test(needle);
}

function paramStrings(params: Readonly<Record<string, JsonValue>> | undefined): string[] {
  const out: string[] = [];
  const visit = (value: JsonValue): void => {
    if (typeof value === 'string') out.push(value);
    else if (typeof value === 'number' || typeof value === 'boolean') out.push(String(value));
    else if (isReadonlyArray(value)) for (const item of value) visit(item);
    else if (value !== null && typeof value === 'object') for (const item of Object.values(value)) visit(item);
  };
  if (params !== undefined) visit(params);
  return out;
}
