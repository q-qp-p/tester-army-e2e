import { promisify } from 'node:util';
import { createGzip, gunzip as gunzipCb } from 'node:zlib';
import { codecStream, create, entries as tarEntries, WriteEntry, zlibCodecs } from 'tar';
import { EngineError, type EngineStorageData } from '@e2e-dev/core/engine';
import type { MobilePlatform } from '../options.ts';
import { invalidState } from '../support.ts';

const gunzipAsync = promisify(gunzipCb);
const codecs = zlibCodecs();

export function assertRawTar(bytes: Buffer): void {
  if (codecs.some((codec) => codec.detect(bytes))) {
    throw invalidState('expected an uncompressed tar archive inside mobile session state');
  }
}

export const MOBILE_STATE_FORMAT = 'mobile-app-state';
export const MOBILE_STATE_VERSION = 1;

export const MAX_STATE_UNCOMPRESSED_BYTES = 128 * 1024 * 1024;
const MAX_STATE_COMPRESSED_BYTES = 64 * 1024 * 1024;
const OUTER_TAR_OVERHEAD_BYTES = 1024 * 1024;
const MAX_MANIFEST_BYTES = 16 * 1024;

export const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'ascii');

const SAFE_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export interface SnapshotFile {
  readonly path: string;
  readonly data: Buffer;
}

export interface SnapshotLimits {
  readonly maxUncompressedBytes?: number;
  readonly maxCompressedBytes?: number;
}

export function isValidGroupId(value: string): boolean {
  return SAFE_IDENTIFIER.test(value) && !value.includes('..');
}

export function isValidPlistName(value: string): boolean {
  return value.endsWith('.plist') && value.length > '.plist'.length && !value.includes('/') && isCleanSnapshotPath(value) && Buffer.byteLength(value) <= 255;
}

function isCleanSnapshotPath(relPath: string): boolean {
  if (relPath.length === 0 || relPath.includes('\0') || relPath.includes('\\') || relPath.startsWith('/')) return false;
  return !relPath.split('/').some((seg) => seg === '' || seg === '.' || seg === '..');
}

async function readStreamBounded(stream: ReadableStream<Uint8Array>, maxBytes: number, label: string): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of stream) {
    total += chunk.byteLength;
    if (total > maxBytes) {
      throw new EngineError('ENGINE_FAILURE', `${label} exceeds the compressed session state limit`, {
        retryable: false,
      });
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function packMobileStateBlob(
  { platform, appId }: { readonly platform: MobilePlatform; readonly appId: string },
  files: readonly SnapshotFile[],
  limits?: SnapshotLimits,
): Promise<EngineStorageData> {
  const maxUncompressed = limits?.maxUncompressedBytes ?? MAX_STATE_UNCOMPRESSED_BYTES;
  const maxCompressed = limits?.maxCompressedBytes ?? MAX_STATE_COMPRESSED_BYTES;

  let payloadBytes = 0;
  const seen = new Set<string>(['manifest.json']);
  const manifest = Buffer.from(JSON.stringify({ format: MOBILE_STATE_FORMAT, version: MOBILE_STATE_VERSION, platform, appId }));
  if (manifest.length > MAX_MANIFEST_BYTES) {
    throw new EngineError('ENGINE_FAILURE', 'mobile session state manifest exceeds the size limit', { retryable: false });
  }
  const writeEntries: WriteEntry[] = [
    new WriteEntry({ path: 'manifest.json', type: 'File', mode: 0o600 }, manifest),
  ];

  for (const file of files) {
    if (!isCleanSnapshotPath(file.path) || seen.has(file.path)) {
      throw new EngineError('ENGINE_FAILURE', 'invalid mobile session state entry path', { retryable: false });
    }
    seen.add(file.path);
    payloadBytes += file.data.length;
    if (payloadBytes > maxUncompressed) {
      throw new EngineError('ENGINE_FAILURE', 'mobile session state exceeds the session state limit', {
        retryable: false,
      });
    }
    writeEntries.push(new WriteEntry({ path: file.path, type: 'File', mode: 0o600 }, file.data));
  }

  let tarBytes = 0;
  const stream = create({ portable: true }, writeEntries)
    .pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        tarBytes += chunk.byteLength;
        if (tarBytes > maxUncompressed + OUTER_TAR_OVERHEAD_BYTES) {
          throw new EngineError('ENGINE_FAILURE', 'mobile session state archive exceeds the session state limit', { retryable: false });
        }
        controller.enqueue(chunk);
      },
    }))
    .pipeThrough(codecStream(createGzip(), true));
  const gz = await readStreamBounded(stream, maxCompressed, 'mobile session state');
  return { data: new Blob([new Uint8Array(gz)], { type: 'application/gzip' }) };
}

export async function unpackMobileStateBlob(
  state: EngineStorageData,
  limits?: SnapshotLimits,
): Promise<{ readonly manifest: unknown; readonly files: Map<string, Buffer> }> {
  const maxUncompressed = limits?.maxUncompressedBytes ?? MAX_STATE_UNCOMPRESSED_BYTES;
  const maxCompressed = limits?.maxCompressedBytes ?? MAX_STATE_COMPRESSED_BYTES;

  if (state.data.size === 0) {
    throw invalidState('invalid mobile session state payload');
  }
  if (state.data.size > maxCompressed) {
    throw invalidState('mobile session state exceeds the compressed session state limit');
  }
  const compressed = Buffer.from(await state.data.arrayBuffer());

  let tarBuf: Buffer;
  try {
    tarBuf = await gunzipAsync(compressed, { maxOutputLength: Math.max(1, maxUncompressed + OUTER_TAR_OVERHEAD_BYTES) });
  } catch (cause) {
    if (typeof cause === 'object' && cause !== null && (cause as { code?: unknown }).code === 'ERR_BUFFER_TOO_LARGE') {
      throw invalidState('mobile session state exceeds the session state limit');
    }
    throw invalidState('mobile session state could not be decompressed');
  }

  assertRawTar(tarBuf);
  const files = new Map<string, Buffer>();
  let manifestBuf: Buffer | undefined;
  let payloadBytes = 0;

  try {
    for await (const entry of tarEntries(tarBuf, { strict: true })) {
      const rel = entry.path.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
      if (entry.type !== 'File' || !isCleanSnapshotPath(rel)) {
        throw invalidState('invalid mobile session state payload');
      }
      if (rel === 'manifest.json') {
        if (manifestBuf !== undefined || entry.size > MAX_MANIFEST_BYTES) {
          throw invalidState('invalid mobile session state payload');
        }
        manifestBuf = Buffer.from(await entry.bytes());
        continue;
      }
      if (files.has(rel)) {
        throw invalidState('invalid mobile session state payload');
      }
      payloadBytes += entry.size;
      if (payloadBytes > maxUncompressed) {
        throw invalidState('mobile session state exceeds the session state limit');
      }
      files.set(rel, Buffer.from(await entry.bytes()));
    }
  } catch (cause) {
    if (cause instanceof EngineError) throw cause;
    throw invalidState('invalid mobile session state payload');
  }

  if (manifestBuf === undefined) {
    throw invalidState('invalid mobile session state payload');
  }
  let manifest: unknown;
  try {
    manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifestBuf));
  } catch {
    throw invalidState('invalid mobile session state payload');
  }
  return { manifest, files };
}

export function isValidSqliteDatabase(data: Buffer): boolean {
  if (data.length < 100 || !data.subarray(0, SQLITE_HEADER.length).equals(SQLITE_HEADER)) {
    return false;
  }
  const rawPageSize = data.readUInt16BE(16);
  const pageSize = rawPageSize === 1 ? 65536 : rawPageSize;
  if (pageSize < 512 || (pageSize & (pageSize - 1)) !== 0) return false;
  const writeVersion = data[18]!;
  const readVersion = data[19]!;
  if ((writeVersion !== 1 && writeVersion !== 2) || (readVersion !== 1 && readVersion !== 2)) {
    return false;
  }
  return data.length >= pageSize && data.length % pageSize === 0;
}

export function isEnoent(cause: unknown): boolean {
  return typeof cause === 'object' && cause !== null && (cause as { code?: unknown }).code === 'ENOENT';
}
