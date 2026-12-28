import { mkdir, open, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { writeFileAtomic } from '../internal/atomic-write.ts';
import { errorMessage } from '../internal/errors.ts';
import { buildTraceEntry, type ActionTrace, type TraceEntry } from './trace.ts';
import { readTraceEntry } from './trace-read.ts';

const RECORDING_NAME_HASH_CHARS = 16;

let recordingYaml: Promise<typeof import('./recording-yaml.ts')> | undefined;

function loadRecordingYaml(): Promise<typeof import('./recording-yaml.ts')> {
  return (recordingYaml ??= import('./recording-yaml.ts'));
}

export const MAX_CACHE_WIRE_BYTES = 1_048_576;

const KEY_HASH = /^[a-f0-9]{64}$/u;

const RECORDING_FILE = /^[a-z0-9]+(?:-[a-z0-9]+)*\.([a-f0-9]{16})\.replay\.yaml$/u;

const LEGACY_FILE = /^[a-f0-9]{64}\.json(?:\.[a-f0-9]{16}\.tmp)?$/u;

const TEMPORARY_FILE = /^[a-z0-9]+(?:-[a-z0-9]+)*\.[a-f0-9]{16}\.replay\.yaml\.[a-f0-9]{16}\.tmp$/u;

export type CacheReadResult =
  | {
      readonly status: 'hit';
      readonly entry: TraceEntry;
      readonly bytes: number;
      /** Set when a person changed the recording after it was written; a file store never overwrites or evicts it. */
      readonly edited?: boolean;
    }
  | { readonly status: 'miss' }
  | { readonly status: 'invalid'; readonly reason: string; readonly bytes?: number; readonly edited?: boolean };

/** Where the replay cache keeps its entries: the file store by default, or a host's own through `cache.store`. */
export interface CacheStore {
  readonly writable: boolean;
  read(keyHash: string): Promise<CacheReadResult>;
  /** Persists one trace, returning its size, or undefined when not written. */
  write(keyHash: string, payload: ActionTrace): Promise<{ bytes: number } | undefined>;
  /**
   * Evicts one entry, best-effort. Called when a replayed or just-recorded
   * flow is implicated in a failed attempt: the entry re-records on the next
   * pass instead of replaying a poisoned flow forever. Optional — a store
   * without eviction merely stays stale until the next confirmed write.
   * Resolves when the entry is absent; rejects when deletion fails so the
   * best-effort caller can avoid reporting a successful eviction.
   */
  delete?(keyHash: string): Promise<void>;
}

export async function readRecording(store: CacheStore, keyHash: string): Promise<CacheReadResult | undefined> {
  try {
    const read = await store.read(keyHash);
    if (read.status !== 'hit') return read;
    let field: string | undefined;
    const entry = readTraceEntry(read.entry, (path) => { field = path; });
    if (entry) return { ...read, entry };
    return { status: 'invalid', reason: `the store returned a malformed recording at ${field ?? 'payload'}`, ...(read.edited && { edited: true }) };
  } catch {
    return undefined;
  }
}

export interface FileCacheStoreOptions {
  readonly directory: string;
  readonly maxBytes: number;
  readonly writable: boolean;
}

export interface StoredRecording {
  readonly name: string;
  readonly keyHash?: string;
  readonly read: Exclude<CacheReadResult, { readonly status: 'miss' }>;
}

export function storeFileKind(name: string): 'recording' | 'legacy' | 'temporary' | undefined {
  if (RECORDING_FILE.test(name)) return 'recording';
  if (LEGACY_FILE.test(name)) return 'legacy';
  if (TEMPORARY_FILE.test(name)) return 'temporary';
  return undefined;
}

function duplicateReason(names: readonly string[]): string {
  return `${names.length} recordings share this key: ${names.join(', ')}`;
}

export class FileCacheStore implements CacheStore {
  readonly writable: boolean;

  private readonly directory: string;
  private readonly maxBytes: number;

  constructor(options: FileCacheStoreOptions) {
    this.directory = options.directory;
    this.maxBytes = Math.min(options.maxBytes, MAX_CACHE_WIRE_BYTES);
    this.writable = options.writable;
  }

  async read(keyHash: string): Promise<CacheReadResult> {
    if (!KEY_HASH.test(keyHash)) return { status: 'invalid', reason: 'key hash is not a SHA-256 digest' };
    const names = await this.namesFor(keyHash);
    if (names.length > 1) return { status: 'invalid', reason: duplicateReason(names) };
    const file = names[0] === undefined ? undefined : await this.readRecording(names[0]);
    if (file === undefined) return { status: 'miss' };
    if (file.read.status === 'hit' && file.keyHash !== keyHash) {
      return { status: 'invalid', reason: `${file.name} records another key`, bytes: file.read.bytes };
    }
    return file.read;
  }

  async write(keyHash: string, payload: ActionTrace, prompt?: string): Promise<{ bytes: number } | undefined> {
    if (!this.writable || !KEY_HASH.test(keyHash)) return undefined;

    const { RECORDING_SUFFIX, recordingSlug, serializeRecording } = await loadRecordingYaml();
    const serialized = serializeRecording(keyHash, buildTraceEntry(payload), prompt);
    if (serialized === undefined) return undefined;
    const bytes = Buffer.byteLength(serialized, 'utf8');
    if (bytes > this.maxBytes) return undefined;

    await mkdir(this.directory, { recursive: true });
    const names = await this.namesFor(keyHash);
    if (names.length > 1) return undefined;
    if (names[0] !== undefined && !(await this.replaceable(names[0], keyHash))) return undefined;
    const name = names[0] ?? `${recordingSlug(payload.recordedFor)}.${keyHash.slice(0, RECORDING_NAME_HASH_CHARS)}${RECORDING_SUFFIX}`;
    await writeFileAtomic(join(this.directory, name), serialized, { mode: 0o600 });
    return { bytes };
  }

  async delete(keyHash: string): Promise<void> {
    if (!this.writable || !KEY_HASH.test(keyHash)) return;
    const names = await this.namesFor(keyHash);
    if (names.length > 1) throw new Error(`${names.length} recordings share key ${keyHash}; none was evicted`);
    if (names[0] === undefined) return;
    if (!(await this.replaceable(names[0], keyHash))) throw new Error(`${names[0]} was edited or cannot be read, so it is kept`);
    try {
      await unlink(join(this.directory, names[0]));
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause;
    }
  }

  async recordings(): Promise<StoredRecording[]> {
    const files = new Map<string, string[]>();
    for (const name of await this.names()) {
      const head = RECORDING_FILE.exec(name)?.[1];
      if (head !== undefined) files.set(head, [...(files.get(head) ?? []), name]);
    }
    const recordings: StoredRecording[] = [];
    for (const names of files.values()) {
      if (names.length > 1) {
        const reason = duplicateReason(names);
        for (const name of names) recordings.push({ name, read: { status: 'invalid', reason } });
        continue;
      }
      const recording = await this.readRecording(names[0]!);
      if (recording !== undefined) recordings.push(recording);
    }
    return recordings.toSorted((a, b) => a.name.localeCompare(b.name));
  }

  private async names(): Promise<string[]> {
    try {
      return await readdir(this.directory);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw cause;
    }
  }

  private async namesFor(keyHash: string): Promise<string[]> {
    const head = keyHash.slice(0, RECORDING_NAME_HASH_CHARS);
    return (await this.names()).filter((name) => RECORDING_FILE.exec(name)?.[1] === head).toSorted();
  }

  private async readRecording(name: string): Promise<StoredRecording | undefined> {
    const loaded = await this.load(name);
    if (loaded === undefined) return undefined;
    if ('reason' in loaded) return { name, read: { status: 'invalid', reason: loaded.reason, ...(loaded.bytes === undefined ? {} : { bytes: loaded.bytes }) } };
    const { text, bytes } = loaded;
    const { parseRecording } = await loadRecordingYaml();
    const parsed = parseRecording(text);
    if ('reason' in parsed) return { name, read: { status: 'invalid', reason: `${name}: ${parsed.reason}`, bytes, edited: true } };
    const head = RECORDING_FILE.exec(name)?.[1];
    const keyHash = typeof parsed.keyHash === 'string' && KEY_HASH.test(parsed.keyHash) && parsed.keyHash.startsWith(head ?? '-') ? parsed.keyHash : undefined;
    let field: string | undefined;
    const entry = readTraceEntry(parsed.entry, (path) => { field = path; });
    if (keyHash === undefined || entry === undefined || !isDeepStrictEqual(parsed.entry, entry)) {
      return {
        name,
        ...(keyHash === undefined ? {} : { keyHash }),
        read: { status: 'invalid', reason: `${name}: invalid ${keyHash === undefined ? 'metadata.key' : field ?? 'metadata.context'}`, bytes, ...(parsed.edited ? { edited: true } : {}) },
      };
    }
    return { name, keyHash, read: { status: 'hit', entry, bytes, ...(parsed.edited ? { edited: true } : {}) } };
  }

  private async replaceable(name: string, keyHash: string): Promise<boolean> {
    const loaded = await this.load(name);
    if (loaded === undefined) return true;
    if ('reason' in loaded) return false;
    const { parseRecording } = await loadRecordingYaml();
    const parsed = parseRecording(loaded.text);
    return !('reason' in parsed) && !parsed.edited && parsed.keyHash === keyHash;
  }

  private async load(name: string): Promise<{ text: string; bytes: number } | { reason: string; bytes?: number } | undefined> {
    const path = join(this.directory, name);
    let bytes: number | undefined;
    try {
      await using file = await open(path, 'r');
      bytes = (await file.stat()).size;
      if (bytes > this.maxBytes) return { reason: `${name} is ${bytes} bytes, over the ${this.maxBytes}-byte limit`, bytes };
      return { text: await file.readFile('utf8'), bytes };
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      return { reason: `${name} is unreadable: ${errorMessage(cause)}`, ...(bytes === undefined ? {} : { bytes }) };
    }
  }
}
