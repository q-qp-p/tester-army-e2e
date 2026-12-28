import { randomBytes } from 'node:crypto';
import { link, mkdir, open, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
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

const PREVIOUS_SUFFIX = '.previous';
const REPLACING_SUFFIX = '.replacing';

const TEMPORARY_FILE = /^[a-z0-9]+(?:-[a-z0-9]+)*\.[a-f0-9]{16}\.replay\.yaml\.[a-f0-9]{16}\.tmp$/u;
const BACKUP_FILE = /^[a-z0-9]+(?:-[a-z0-9]+)*\.[a-f0-9]{16}\.replay\.yaml\.[a-f0-9]{16}\.bak$/u;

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

type RecordingRead = CacheReadResult & { readonly locked?: true };

export function lockNotice(keyHash: string): string {
  return `Found a writer lock .${keyHash.slice(0, RECORDING_NAME_HASH_CHARS)}.lock. After all writers exit, recover any edits and remove the leftover lock to resume writes.`;
}

export async function readRecording(store: CacheStore, keyHash: string): Promise<RecordingRead | undefined> {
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

export function storeFileKind(name: string): 'recording' | 'legacy' | 'temporary' | 'replacing' | 'backup' | undefined {
  if (RECORDING_FILE.test(name)) return 'recording';
  if (LEGACY_FILE.test(name)) return 'legacy';
  if (TEMPORARY_FILE.test(name)) return 'temporary';
  if (BACKUP_FILE.test(name)) return 'backup';
  if (name.startsWith('.') && name.endsWith(REPLACING_SUFFIX) && RECORDING_FILE.test(name.slice(1, -REPLACING_SUFFIX.length))) return 'replacing';
  if (name.startsWith('.') && name.endsWith(PREVIOUS_SUFFIX)) {
    const original = name.slice(1, -PREVIOUS_SUFFIX.length).replace(/\.[a-f0-9]{16}$/u, '');
    if (RECORDING_FILE.test(original)) return 'temporary';
  }
  return undefined;
}

async function publish(source: string, destination: string): Promise<boolean> {
  try {
    await link(source, destination);
    return true;
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') return false;
    if (code === undefined) throw cause;
    const hint = code === 'ENOTSUP' || code === 'EOPNOTSUPP' || code === 'EPERM'
      ? ' Set E2E_CACHE_DIR to a local filesystem that supports hard links.'
      : '';
    throw Object.assign(new Error(`Could not create a cache hard link (${code}).${hint}`, { cause }), { code });
  }
}

function duplicateReason(names: readonly string[]): string {
  return `${names.length} recordings share this key: ${names.join(', ')}`;
}

export class FileCacheStore implements CacheStore {
  readonly writable: boolean;

  private readonly directory: string;
  private readonly maxBytes: number;
  private index?: { stamp: string; files: Map<string, string[]>; locks: Set<string> };

  constructor(options: FileCacheStoreOptions) {
    this.directory = options.directory;
    this.maxBytes = Math.min(options.maxBytes, MAX_CACHE_WIRE_BYTES);
    this.writable = options.writable;
  }

  async read(keyHash: string): Promise<RecordingRead> {
    if (!KEY_HASH.test(keyHash)) return { status: 'invalid', reason: 'key hash is not a SHA-256 digest' };
    const { files, locks } = await this.readIndex();
    const head = keyHash.slice(0, RECORDING_NAME_HASH_CHARS);
    const names = files.get(head) ?? [];
    const lock = this.writable && locks.has(`.${head}.lock`) ? { locked: true as const } : {};
    if (names.length > 1) return { status: 'invalid', reason: duplicateReason(names) };
    const file = names[0] === undefined ? undefined : await this.readRecording(names[0]);
    if (file === undefined) return { status: 'miss', ...lock };
    if (file.read.status === 'hit' && file.keyHash !== keyHash) {
      return { status: 'invalid', reason: `${file.name} records another key`, bytes: file.read.bytes };
    }
    return { ...file.read, ...lock };
  }

  async write(keyHash: string, payload: ActionTrace, prompt?: string): Promise<{ bytes: number } | undefined> {
    if (!this.writable || !KEY_HASH.test(keyHash)) return undefined;

    const existing = await this.namesFor(keyHash);
    if (existing.length > 1) return undefined;
    const { RECORDING_SUFFIX, recordingSlug, serializeRecording } = await loadRecordingYaml();
    const name = existing[0] ?? `${recordingSlug(payload.recordedFor)}.${keyHash.slice(0, RECORDING_NAME_HASH_CHARS)}${RECORDING_SUFFIX}`;

    const serialized = serializeRecording(keyHash, buildTraceEntry(payload), prompt);
    if (serialized === undefined) return undefined;
    const bytes = Buffer.byteLength(serialized, 'utf8');
    if (bytes > this.maxBytes) return undefined;

    await mkdir(this.directory, { recursive: true });
    const file = join(this.directory, name);
    const pending = `${file}.${randomBytes(8).toString('hex')}.tmp`;
    try {
      await writeFile(pending, serialized, { mode: 0o600, flag: 'wx' });
      const published = await this.commit(name, keyHash, pending, existing.length === 0);
      return published ? { bytes } : undefined;
    } finally {
      await unlink(pending).catch(() => undefined);
    }
  }

  async delete(keyHash: string): Promise<void> {
    if (!this.writable || !KEY_HASH.test(keyHash)) return;
    const names = await this.namesFor(keyHash);
    if (names.length > 1) throw new Error(`${names.length} recordings share key ${keyHash}; none was evicted`);
    if (names[0] === undefined) return;
    if (!(await this.commit(names[0], keyHash)) || (await this.namesFor(keyHash)).length > 0) {
      throw new Error(`${names[0]} was edited or cannot be read, so it is kept`);
    }
  }

  private async commit(name: string, keyHash: string, pending?: string, create = false): Promise<boolean> {
    const file = join(this.directory, name);
    const lock = join(this.directory, `.${keyHash.slice(0, RECORDING_NAME_HASH_CHARS)}.lock`);
    if (!(await publish(pending ?? file, lock))) {
      if (!pending) throw new Error(lockNotice(keyHash));
      return false;
    }
    try {
      const names = await this.names();
      if (names.includes(`.${name}${REPLACING_SUFFIX}`)) return false;
      if (create && pending) return await publish(pending, file);
      return await this.replace(name, keyHash, pending);
    } finally {
      await unlink(lock);
    }
  }

  private async replace(name: string, keyHash: string, pending?: string): Promise<boolean> {
    if (!(await this.replaceable(name, keyHash))) return false;
    const file = join(this.directory, name);
    const version = `${name}.${randomBytes(8).toString('hex')}`;
    const recovery = join(this.directory, `.${version}${PREVIOUS_SUFFIX}`);
    const conflict = `${version}.bak`;
    const backup = pending ? `.${name}${REPLACING_SUFFIX}` : conflict;
    const claimed = join(this.directory, backup);
    try {
      await rename(file, claimed);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return pending === undefined;
      throw cause;
    }

    let restore = true;
    try {
      if (!(await this.replaceable(backup, keyHash))) return false;
      const published = pending === undefined || await publish(pending, file);
      restore = false;
      return published;
    } finally {
      if (await publish(claimed, restore ? file : recovery)) await unlink(claimed);
      else if (pending) await rename(claimed, join(this.directory, conflict));
    }
  }

  private async readIndex() {
    let stamp: string | undefined;
    try {
      const dir = await stat(this.directory, { bigint: true });
      if (Date.now() - Number(dir.ctimeMs) > 1_000) stamp = `${dir.dev}:${dir.ino}:${dir.mtimeNs}:${dir.ctimeNs}`;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause;
      return { files: new Map<string, string[]>(), locks: new Set<string>() };
    }
    if (stamp && this.index?.stamp === stamp) return this.index;
    const files = new Map<string, string[]>();
    const locks = new Set<string>();
    for (const name of await this.activeNames()) {
      if (name.endsWith('.lock')) locks.add(name);
      const head = RECORDING_FILE.exec(name)?.[1];
      if (!head) continue;
      const matches = files.get(head);
      if (matches) matches.push(name);
      else files.set(head, [name]);
    }
    if (stamp) this.index = { stamp, files, locks };
    return { files, locks };
  }

  private async activeNames(): Promise<string[]> {
    const names = await this.names();
    return [...new Set(names.map((name) => name.startsWith('.') && name.endsWith(REPLACING_SUFFIX)
      ? name.slice(1, -REPLACING_SUFFIX.length) : name))];
  }

  async recordings(): Promise<StoredRecording[]> {
    const recordings: StoredRecording[] = [];
    const { files } = await this.readIndex();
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
    return (await this.activeNames()).filter((name) => RECORDING_FILE.exec(name)?.[1] === head).toSorted();
  }

  private async readRecording(name: string): Promise<StoredRecording | undefined> {
    const loaded = await this.load(name) ?? await this.load(`.${name}${REPLACING_SUFFIX}`) ?? await this.load(name);
    if (loaded === undefined) return undefined;
    const { name: filename } = loaded;
    if ('reason' in loaded) return { name: filename, read: { status: 'invalid', reason: loaded.reason, ...(loaded.bytes === undefined ? {} : { bytes: loaded.bytes }) } };
    const { text, bytes } = loaded;
    const { parseRecording } = await loadRecordingYaml();
    const parsed = parseRecording(text);
    if ('reason' in parsed) return { name: filename, read: { status: 'invalid', reason: `${filename}: ${parsed.reason}`, bytes, edited: true } };
    const head = RECORDING_FILE.exec(name)?.[1];
    const keyHash = typeof parsed.keyHash === 'string' && KEY_HASH.test(parsed.keyHash) && parsed.keyHash.startsWith(head ?? '-') ? parsed.keyHash : undefined;
    let field: string | undefined;
    const entry = readTraceEntry(parsed.entry, (path) => { field = path; });
    if (keyHash === undefined || entry === undefined || !isDeepStrictEqual(parsed.entry, entry)) {
      return {
        name: filename,
        ...(keyHash === undefined ? {} : { keyHash }),
        read: { status: 'invalid', reason: `${filename}: invalid ${keyHash === undefined ? 'metadata.key' : field ?? 'metadata.context'}`, bytes, ...(parsed.edited ? { edited: true } : {}) },
      };
    }
    return { name: filename, keyHash, read: { status: 'hit', entry, bytes, ...(parsed.edited ? { edited: true } : {}) } };
  }

  private async replaceable(name: string, keyHash: string): Promise<boolean> {
    const loaded = await this.load(name);
    if (!loaded || 'reason' in loaded) return false;
    const { parseRecording } = await loadRecordingYaml();
    const parsed = parseRecording(loaded.text);
    return !('reason' in parsed) && !parsed.edited && parsed.keyHash === keyHash;
  }

  private async load(name: string): Promise<({ text: string; bytes: number } | { reason: string; bytes?: number }) & { name: string } | undefined> {
    const path = join(this.directory, name);
    let bytes: number | undefined;
    try {
      await using file = await open(path, 'r');
      bytes = (await file.stat()).size;
      if (bytes > this.maxBytes) return { name, reason: `${name} is ${bytes} bytes, over the ${this.maxBytes}-byte limit`, bytes };
      return { name, text: await file.readFile('utf8'), bytes };
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      return { name, reason: `${name} is unreadable: ${errorMessage(cause)}`, ...(bytes === undefined ? {} : { bytes }) };
    }
  }
}
