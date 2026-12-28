import { isDeepStrictEqual } from 'node:util';
import { Document, isMap, isScalar, isSeq, LineCounter, parseDocument, Scalar, visit } from 'yaml';
import { canonicalDigest } from '../internal/ids.ts';
import { callDigest, contextFingerprint } from './identity.ts';
import { readRecordedModel } from './trace-fields.ts';
import { MAX_TRACE_DESCRIPTOR_CHARS, type ActionTrace, type TraceEntry } from './trace.ts';

export const RECORDING_SUFFIX = '.replay.yaml';

const MAX_SLUG_CHARS = 60;

const ASCII_SPELLING = new Map([['ł', 'l'], ['ø', 'o'], ['đ', 'd'], ['ð', 'd'], ['ħ', 'h'], ['ı', 'i'], ['ß', 'ss'], ['æ', 'ae'], ['œ', 'oe'], ['þ', 'th']]);

const EDIT_HEADER = '# Edit checks and steps here. Delete this file to record again.';
const REVIEW_HEADER = '# Review only. Delete this file to record again.';
const WINDOWS_DEVICE_SLUG = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu;
const CHECKSUM_PREFIX = '# e2e-checksum: ';
const CHECKSUM_LINE = /(?:^|\n)# e2e-checksum: ([a-f0-9]{64})[ \t]*(?:\n[ \t]*(?:#(?! e2e-checksum: )[^\n]*)?)*$/u;

const LINE_ENDS_IN_WHITESPACE = /[ \t]$/mu;

const SECTION_STARTS = new Set(['prompt', 'startPath', 'verify', 'steps', 'metadata']);
const FIELDS = new Set(['format', 'test', 'target', 'actor', 'prompt', 'summary', 'startPath', 'endPath', 'truncated', 'steps', 'verify', 'metadata']);

export interface ParsedRecording {
  readonly keyHash: unknown;
  readonly entry: unknown;
  readonly edited: boolean;
}

export function serializeRecording(keyHash: string, entry: TraceEntry, prompt?: string): string | undefined {
  const { recordedFor, recordedBy, keyedBy, assertionDigest, summary, actions, startPath, endPath, truncated, verify, executor: _executor, ...unknown } = entry.payload;
  if (Object.keys(unknown).length) return undefined;
  const assertion = assertionDigest !== undefined;
  if (assertion && (actions.length || truncated !== undefined)) return undefined;
  const document = {
    format: entry.schemaVersion,
    test: recordingTitle(recordedFor),
    target: recordedFor?.targetId,
    actor: recordedFor?.actor,
    prompt,
    summary: assertion ? undefined : summary,
    startPath,
    endPath,
    truncated,
    verify,
    steps: assertion ? undefined : actions,
    metadata: {
      key: keyHash,
      recordedAt: entry.createdAt,
      evidence: assertionDigest,
      call: assertion ? undefined : callDigest(recordedFor),
      repeat: assertion ? undefined : recordedFor?.callIndex || undefined,
      context: assertion ? undefined : contextFingerprint(keyedBy),
      recordedBy,
    },
  };
  const plain: unknown = JSON.parse(JSON.stringify(document));

  const yaml = new Document(plain, { aliasDuplicateObjects: false, version: '1.2' });
  if (!isMap(yaml.contents)) return undefined;
  for (const { key, value } of yaml.contents.items) {
    if (!isScalar(key) || !SECTION_STARTS.has(key.toString())) continue;
    key.spaceBefore = true;
    if (isSeq(value)) {
      for (const item of value.items.slice(1)) {
        if (isMap(item)) item.spaceBefore = true;
      }
    }
  }
  visit(yaml, {
    Scalar(_key, scalar) {
      const { value } = scalar;
      if (typeof value === 'string' && value.includes('\n') && LINE_ENDS_IN_WHITESPACE.test(value)) scalar.type = Scalar.QUOTE_DOUBLE;
    },
  });
  const header = assertion || verify.length === 0 || actions.some((action) => 'derived' in action) ? REVIEW_HEADER : EDIT_HEADER;
  const body = `${header}\n\n${yaml.toString({ lineWidth: 0, minContentWidth: 0, doubleQuotedMinMultiLineLength: Infinity })}\n`;
  const text = `${body}${CHECKSUM_PREFIX}${canonicalDigest(plain)}\n`;
  const parsed = parseYaml(text);
  if ('reason' in parsed || isEdited(text, parsed.value) || !isDeepStrictEqual(parsed.value, plain)) return undefined;
  return text;
}

export function parseRecording(source: string): ParsedRecording | { readonly reason: string } {
  const text = normalizeLineEndings(source);
  const parsed = parseYaml(text);
  if ('reason' in parsed) return parsed;
  const { value: data } = parsed;
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return { reason: 'expected a single plain YAML mapping' };
  return readDocument(data as Record<string, unknown>, isEdited(text, data));
}

function readDocument(data: Record<string, unknown>, edited: boolean): ParsedRecording | { readonly reason: string } {
  if (Object.keys(data).some((field) => !FIELDS.has(field))) return { reason: 'unknown top-level recording field' };
  const { format, test, target, actor, prompt, summary, steps, metadata, ...checks } = data;
  if (prompt !== undefined && typeof prompt !== 'string') return { reason: 'prompt must be a string' };
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return { reason: 'metadata must be a mapping' };
  const { key, recordedAt, evidence, call, repeat, context, recordedBy } = metadata as Record<string, unknown>;
  const assertion = evidence !== undefined;
  if (assertion && [steps, summary, call, context, repeat].some((value) => value !== undefined)) {
    return { reason: 'assertion recordings cannot include steps, summary, metadata.call, metadata.context, or metadata.repeat' };
  }
  const model = readRecordedModel(recordedBy, MAX_TRACE_DESCRIPTOR_CHARS);
  const source = [test, target, actor, call, repeat].every((value) => value === undefined)
    ? undefined
    : {
        testId: test, targetId: target, callDigest: call ?? null,
        ...(actor === undefined ? {} : { actor }),
        ...(repeat === undefined && call === undefined ? {} : { callIndex: repeat ?? 0 }),
      };
  return {
    keyHash: key,
    entry: {
      schemaVersion: format,
      createdAt: recordedAt,
      payload: {
        ...checks,
        actions: assertion ? [] : steps,
        summary: assertion ? 'Verify the assertion on the current screen' : summary,
        executor: { name: assertion ? 'agent.assert' : 'agent.act' },
        ...(source && { recordedFor: source }),
        ...(model && { recordedBy: model }),
        ...(assertion && { assertionDigest: evidence }),
        ...(context === undefined ? {} : { keyedBy: context }),
      },
    },
    edited,
  };
}

export function recordingSlug(source: ActionTrace['recordedFor']): string {
  const [file = '', ...titles] = recordingTitle(source)?.split('::') ?? [];
  const base = file.slice(file.lastIndexOf('/') + 1).split('.')[0] ?? '';
  const words = [base, ...titles]
    .join(' ')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/gu, (letter) => ASCII_SPELLING.get(letter) ?? letter)
    .split(/[^a-z0-9]+/u)
    .filter((word) => word !== '');
  let slug = '';
  for (const word of words) {
    const next = slug === '' ? word : `${slug}-${word}`;
    if (next.length > MAX_SLUG_CHARS) break;
    slug = next;
  }
  if (WINDOWS_DEVICE_SLUG.test(slug)) return `step-${slug}`;
  return slug === '' ? 'step' : slug;
}

function parseYaml(text: string): { readonly value: unknown } | { readonly reason: string } {
  const lineCounter = new LineCounter();
  const document = parseDocument(text, { version: '1.2', schema: 'core', merge: false, uniqueKeys: true, strict: true, prettyErrors: false, lineCounter });
  const issue = document.errors[0] ?? document.warnings[0];
  if (issue !== undefined) {
    const { line, col } = lineCounter.linePos(issue.pos[0]);
    return { reason: `invalid YAML at line ${line}, column ${col} (${issue.code})` };
  }
  try {
    return { value: document.toJS({ maxAliasCount: 0 }) };
  } catch {
    return { reason: 'could not read YAML values. Aliases are unsupported' };
  }
}

function isEdited(text: string, value: unknown): boolean {
  const match = CHECKSUM_LINE.exec(text);
  if (match === null) return true;
  try {
    return canonicalDigest(value) !== match[1];
  } catch {
    return true;
  }
}

function normalizeLineEndings(text: string): string {
  return text.replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n');
}

export function recordingTitle(source: ActionTrace['recordedFor']): string | undefined {
  if (!source) return undefined;
  if ('callDigest' in source) return source.testId.replace(/\p{Cc}/gu, ' ');
  return source.testId.split('::').map((part, index) => {
    try {
      return (index === 0 ? part : decodeURIComponent(part)).replace(/\p{Cc}/gu, ' ');
    } catch {
      return part.replace(/\p{Cc}/gu, ' ');
    }
  }).join('::');
}
