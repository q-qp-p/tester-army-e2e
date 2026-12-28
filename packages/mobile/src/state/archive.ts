import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  rmSync,
  unlinkSync,
  type Stats,
} from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { EngineError } from '@e2e-dev/core/engine';
import { create, entries, EntryData, extract, Header, UnpackBase, WriteEntry, type PackInput } from 'tar';
import { invalidState } from '../support.ts';
import {
  assertRawTar,
  isEnoent,
  MAX_STATE_UNCOMPRESSED_BYTES,
  SQLITE_HEADER,
} from './codec.ts';

export type SqliteSnapshotter = (filePath: string, remainingBytes: number) => Promise<Buffer | undefined>;

export interface PackDirectoryOptions {
  readonly exclude?: ReadonlySet<string>;
  readonly snapshotSqlite?: SqliteSnapshotter;
  readonly maxUncompressedBytes?: number;
  readonly onUncompressedBytes?: (bytes: number) => void;
}

export interface ValidateTarOptions {
  readonly protectedPaths?: ReadonlySet<string>;
  readonly requireDirs?: ReadonlySet<string>;
  readonly extractor?: 'node-tar' | 'toybox';
  readonly maxUncompressedBytes?: number;
}

export interface UnpackDirectoryOptions {
  readonly preserve?: ReadonlySet<string>;
  readonly clearDirs?: readonly string[];
  readonly ensureDirs?: readonly string[];
}

const ANDROID_PROTECTED_PATHS: ReadonlySet<string> = new Set(['lib']);
const ALLOWED_TAR_TYPES: ReadonlySet<string> = new Set(['File', 'Directory', 'SymbolicLink']);
const TOYBOX_USTAR_MAX_BYTES = 100;
const USTAR_PREFIX_BYTES = 155;
const USTAR_MAX_MTIME_SECONDS = 0o77777777777;
const strictTar = new UnpackBase({ cwd: '/container', fs: {}, strict: true });

function normalizeKey(relPath: string, caseInsensitive: boolean): string {
  return caseInsensitive ? relPath.normalize('NFKD').toLowerCase() : relPath;
}

function buildKeySet(paths: ReadonlySet<string> | undefined, caseInsensitive: boolean): Set<string> {
  const keys = new Set<string>();
  if (paths === undefined) return keys;
  for (const item of paths) keys.add(normalizeKey(item, caseInsensitive));
  return keys;
}

function matchesPrefix(relPath: string, keySet: ReadonlySet<string>, caseInsensitive: boolean): boolean {
  if (keySet.size === 0) return false;
  const parts = relPath.split('/');
  let prefix = '';
  for (let i = 0; i < parts.length; i++) {
    prefix = i === 0 ? parts[0]! : `${prefix}/${parts[i]!}`;
    if (keySet.has(normalizeKey(prefix, caseInsensitive))) return true;
  }
  return false;
}

function normalizeEntryPath(rawPath: string): string {
  const stripped = rawPath.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
  return stripped === '.' ? '' : stripped;
}

function isSafeRelativePath(relPath: string): boolean {
  if (relPath.length === 0 || relPath.includes('\0') || relPath.includes('\\') || relPath.startsWith('/')) return false;
  return !relPath.split('/').some((seg) => seg === '' || seg === '.' || seg === '..');
}

function canExtract(entry: EntryData): boolean {
  try {
    return strictTar.check(entry);
  } catch {
    return false;
  }
}

function internalSymlinkTarget(
  entryRelPath: string,
  target: string,
  protectedKeys: ReadonlySet<string>,
  caseInsensitive: boolean,
): string | undefined {
  if (target.length === 0 || target.includes('\0') || target.includes('\\') || target.startsWith('/')) return undefined;
  const parts = target.split('/');
  const firstName = parts.findIndex((part) => part !== '' && part !== '.' && part !== '..');
  if (firstName !== -1 && parts.includes('..', firstName)) return undefined;
  const resolved = path.posix.join(path.posix.dirname(entryRelPath), target);
  if (resolved === '.' || resolved === '..' || resolved.startsWith('../') || resolved.startsWith('/')) return undefined;
  return matchesPrefix(resolved, protectedKeys, caseInsensitive) ? undefined : resolved;
}

function lstatOrUndefined(filePath: string): Stats | undefined {
  try {
    return lstatSync(filePath);
  } catch (cause) {
    if (isEnoent(cause)) return undefined;
    throw cause;
  }
}

function isSqliteFile(filePath: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, 'r');
    const header = Buffer.alloc(SQLITE_HEADER.length);
    return readSync(fd, header, 0, header.length, 0) === SQLITE_HEADER.length && header.equals(SQLITE_HEADER);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function removeTreeSafe(targetAbs: string): void {
  const stat = lstatOrUndefined(targetAbs);
  if (stat === undefined) return;
  if (stat.isDirectory()) {
    chmodSync(targetAbs, 0o700);
    for (const child of readdirSync(targetAbs)) {
      removeTreeSafe(path.join(targetAbs, child));
    }
    rmSync(targetAbs, { recursive: true, force: true });
    return;
  }
  try {
    unlinkSync(targetAbs);
  } catch (cause) {
    if (!isEnoent(cause)) throw cause;
  }
}

async function readStreamToBuffer(stream: ReadableStream<Uint8Array>, maxBytes: number, label: string): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of stream) {
    total += chunk.byteLength;
    if (total > maxBytes) {
      throw new EngineError('ENGINE_FAILURE', `${label} exceeds the ${Math.floor(maxBytes / (1024 * 1024))} MiB session state limit`, {
        retryable: false,
      });
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function packDirectory(rootDir: string, options: PackDirectoryOptions = {}): Promise<Buffer> {
  const canonicalRoot = realpathSync.native(rootDir);
  const excludeKeys = buildKeySet(options.exclude, true);
  const maxUncompressed = options.maxUncompressedBytes ?? MAX_STATE_UNCOMPRESSED_BYTES;

  const syntheticEntries: WriteEntry[] = [];
  const skipDiskPaths = new Set<string>();
  const symlinkKeys = new Set<string>();
  const seenHardLinkInodes = new Set<string>();
  let accountedBytes = 0;
  const account = (bytes: number): void => {
    accountedBytes += bytes;
    if (accountedBytes > maxUncompressed) {
      throw new EngineError('ENGINE_FAILURE', 'app data container exceeds the session state limit', { retryable: false });
    }
  };

  const visit = async (dirAbs: string, relPrefix: string): Promise<void> => {
    let dirents;
    try {
      dirents = readdirSync(dirAbs, { withFileTypes: true });
    } catch (cause) {
      if (isEnoent(cause)) return;
      throw cause;
    }
    for (const entry of dirents) {
      const rel = relPrefix === '' ? entry.name : `${relPrefix}/${entry.name}`;
      if (matchesPrefix(rel, excludeKeys, true)) continue;
      const abs = path.join(dirAbs, entry.name);
      const freshStat = lstatOrUndefined(abs);
      if (freshStat === undefined) continue;
      if (freshStat.isSymbolicLink()) {
        symlinkKeys.add(normalizeKey(rel, true));
        continue;
      }
      if (freshStat.isDirectory()) {
        try {
          const canonicalChild = realpathSync.native(abs);
          if (canonicalChild !== canonicalRoot && !canonicalChild.startsWith(`${canonicalRoot}${path.sep}`)) continue;
        } catch {
          continue;
        }
        await visit(abs, rel);
        continue;
      }
      if (!freshStat.isFile()) continue;
      if (options.snapshotSqlite !== undefined && isSqliteFile(abs)) {
        const backup = await options.snapshotSqlite(abs, Math.max(0, maxUncompressed - accountedBytes));
        if (backup !== undefined) {
          account(backup.length);
          const stat = lstatOrUndefined(abs);
          syntheticEntries.push(
            new WriteEntry(
              {
                path: rel,
                type: 'File',
                mode: stat ? stat.mode & 0o777 : 0o644,
                ...(stat?.mtime === undefined ? {} : { mtime: stat.mtime }),
              },
              backup,
            ),
          );
          skipDiskPaths.add(rel);
          skipDiskPaths.add(`${rel}-wal`);
          skipDiskPaths.add(`${rel}-shm`);
          skipDiskPaths.add(`${rel}-journal`);
        }
        continue;
      }
      if (freshStat.nlink <= 1) continue;
      const inodeKey = `${String(freshStat.dev)}:${String(freshStat.ino)}`;
      if (!seenHardLinkInodes.has(inodeKey)) {
        seenHardLinkInodes.add(inodeKey);
        continue;
      }
      let fd: number | undefined;
      let data: Buffer;
      let openStat: Stats;
      try {
        fd = openSync(abs, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
        openStat = fstatSync(fd);
        if (!openStat.isFile()) continue;
        account(openStat.size);
        data = readFileSync(fd);
      } catch (cause) {
        const code = typeof cause === 'object' && cause !== null ? (cause as { code?: unknown }).code : undefined;
        if (code === 'ENOENT' || code === 'ELOOP' || code === 'EISDIR' || code === 'ENOTDIR') continue;
        throw cause;
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
      syntheticEntries.push(
        new WriteEntry(
          {
            path: rel,
            type: 'File',
            mode: openStat.mode & 0o777,
            mtime: openStat.mtime,
          },
          data,
        ),
      );
      skipDiskPaths.add(rel);
    }
  };
  await visit(rootDir, '');

  const topLevelDiskPaths: string[] = [];
  for (const name of readdirSync(canonicalRoot)) {
    if (matchesPrefix(name, excludeKeys, true)) continue;
    topLevelDiskPaths.push(`./${name}`);
  }

  const inputs: PackInput[] = [...topLevelDiskPaths, ...syntheticEntries];
  if (inputs.length === 0) {
    options.onUncompressedBytes?.(0);
    return Buffer.alloc(0);
  }

  const fileModes = new Map(syntheticEntries.map((entry) => [entry.path, entry.mode]));
  const stream = create(
    {
      cwd: canonicalRoot,
      portable: true,
      onWriteEntry: (entry) => {
        if (entry.type !== 'File') return;
        const mode = fileModes.get(normalizeEntryPath(entry.path));
        if (mode !== undefined) entry.mode = mode & 0o777;
      },
      filter: (entryPath, stat) => {
        const rel = normalizeEntryPath(entryPath);
        if (rel === '') return true;
        if (matchesPrefix(rel, excludeKeys, true)) return false;
        if (skipDiskPaths.has(rel)) return false;
        if ('isSymbolicLink' in stat && typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink()) {
          try {
            const target = readlinkSync(path.join(canonicalRoot, rel));
            const link = new EntryData(new Header({ type: 'SymbolicLink', path: entryPath, linkpath: target }));
            if (!canExtract(link)) return false;
            const resolved = internalSymlinkTarget(rel, target, excludeKeys, true);
            return resolved !== undefined && !matchesPrefix(resolved, symlinkKeys, true);
          } catch {
            return false;
          }
        }
        if ('isFile' in stat && typeof stat.isFile === 'function' && stat.isFile()) {
          fileModes.set(rel, stat.mode);
          account(stat.size);
        }
        return true;
      },
    },
    inputs,
  );

  const tarBuffer = await readStreamToBuffer(stream, maxUncompressed + 4 * 1024 * 1024, 'app data container');
  options.onUncompressedBytes?.(accountedBytes);
  return tarBuffer;
}

export async function validateTarBuffer(tarBuffer: Buffer, options: ValidateTarOptions = {}): Promise<Buffer> {
  if (tarBuffer.length === 0) return tarBuffer;
  assertRawTar(tarBuffer);
  const extractor = options.extractor ?? 'node-tar';
  const caseInsensitive = extractor === 'node-tar';
  const seenKeys = new Set<string>();
  const parentDirs: string[] = [];
  const symlinkKeys = new Set<string>();
  const symlinkTargets: string[] = [];
  const androidEntries: WriteEntry[] | undefined = extractor === 'toybox' ? [] : undefined;
  const protectedKeys = buildKeySet(options.protectedPaths, caseInsensitive);
  const requireDirKeys = buildKeySet(options.requireDirs, caseInsensitive);
  const maxUncompressed = options.maxUncompressedBytes ?? MAX_STATE_UNCOMPRESSED_BYTES;
  let totalBytes = 0;

  try {
    for await (const entry of entries(tarBuffer, { strict: true })) {
      const rel = normalizeEntryPath(entry.path);
      if (!ALLOWED_TAR_TYPES.has(entry.type)) {
        throw invalidState(`session state archive contains unsupported entry type "${entry.type}"`);
      }
      if (extractor === 'node-tar' && !canExtract(entry)) {
        throw invalidState(entry.type === 'SymbolicLink'
          ? 'session state archive contains an unsafe symlink'
          : 'session state archive contains an invalid path');
      }
      if (rel === '' && entry.type === 'Directory') {
        await entry.bytes();
        continue;
      }
      if (!isSafeRelativePath(rel)) {
        throw invalidState('session state archive contains an invalid path');
      }
      const key = normalizeKey(rel, caseInsensitive);
      if (matchesPrefix(rel, protectedKeys, caseInsensitive)) {
        throw invalidState('session state archive attempts to write a protected container path');
      }
      if (requireDirKeys.has(key) && entry.type !== 'Directory') {
        throw invalidState('session state archive must not replace required directory');
      }
      if (extractor === 'toybox' && entry.type === 'Directory' && ((entry.mode ?? 0) & 0o300) !== 0o300) {
        throw invalidState('Android session state directories must be writable and searchable by the app');
      }
      if (entry.type === 'SymbolicLink') {
        const target = entry.linkpath ?? '';
        const resolved = internalSymlinkTarget(rel, target, protectedKeys, caseInsensitive);
        if (resolved === undefined) {
          throw invalidState('session state archive contains an unsafe symlink');
        }
        if (seenKeys.has(key)) {
          throw invalidState('session state archive conflicts with a symlink');
        }
        symlinkKeys.add(key);
        symlinkTargets.push(resolved);
        if (
          extractor === 'toybox' &&
          (Buffer.byteLength(rel) > TOYBOX_USTAR_MAX_BYTES || Buffer.byteLength(target) > TOYBOX_USTAR_MAX_BYTES)
        ) {
          throw invalidState('session state archive symlink exceeds Android ustar length limit');
        }
      } else if (symlinkKeys.has(key)) {
        throw invalidState('session state archive conflicts with a symlink');
      }
      seenKeys.add(key);
      const slash = rel.lastIndexOf('/');
      if (slash !== -1) parentDirs.push(rel.slice(0, slash));
      totalBytes += entry.size;
      if (totalBytes > maxUncompressed) {
        throw invalidState('session state archive exceeds the session state limit');
      }
      const bytes = await entry.bytes();
      androidEntries?.push(androidTarEntry(rel, entry, bytes));
    }
  } catch (cause) {
    if (cause instanceof EngineError) throw cause;
    throw invalidState('session state archive is invalid');
  }
  if (parentDirs.some((parent) => matchesPrefix(parent, symlinkKeys, caseInsensitive))) {
    throw invalidState('session state archive traverses a symlink');
  }
  if (symlinkTargets.some((target) => matchesPrefix(target, symlinkKeys, caseInsensitive))) {
    throw invalidState('session state archive contains a symlink chain');
  }
  return androidEntries === undefined ? tarBuffer : packAndroidTar(androidEntries);
}

async function openContainerFile(file: string, flags: number | string, mode: number): Promise<fs.FileHandle> {
  const handle = await fs.open(file, flags, mode);
  try {
    if (mode & process.umask()) await handle.chmod(mode & 0o777);
    return handle;
  } catch (cause) {
    await handle.close();
    throw cause;
  }
}

export async function unpackDirectory(destDir: string, tarBuffer: Buffer | undefined, options: UnpackDirectoryOptions = {}): Promise<void> {
  const canonicalRoot = realpathSync.native(destDir);
  const preserveKeys = buildKeySet(options.preserve, true);
  const clearKeys = buildKeySet(new Set(options.clearDirs ?? []), true);

  for (const name of readdirSync(canonicalRoot)) {
    const key = normalizeKey(name, true);
    if (preserveKeys.has(key)) continue;
    const childAbs = path.join(canonicalRoot, name);
    if (clearKeys.has(key)) {
      const stat = lstatOrUndefined(childAbs);
      if (stat?.isDirectory()) {
        chmodSync(childAbs, 0o700);
        for (const grand of readdirSync(childAbs)) removeTreeSafe(path.join(childAbs, grand));
        continue;
      }
    }
    removeTreeSafe(childAbs);
  }

  if (tarBuffer !== undefined && tarBuffer.length > 0) {
    try {
      await extract({
        input: tarBuffer,
        cwd: canonicalRoot,
        fs: { ...fs, open: openContainerFile },
        strict: true,
        unlink: true,
        preservePaths: false,
        chmod: true,
      });
    } catch (cause) {
      if (cause instanceof EngineError) throw cause;
      throw invalidState('could not unpack session state archive');
    }
  }

  for (const rel of options.ensureDirs ?? []) {
    mkdirSync(path.join(canonicalRoot, rel), { recursive: true });
  }
}

function androidTarEntry(rel: string, entry: EntryData, bytes: Uint8Array): WriteEntry {
  const mode = (entry.mode ?? 0o600) & 0o777;
  if (entry.type === 'Directory') {
    return new WriteEntry({ path: rel, type: 'Directory', mode: (mode & 0o055) | 0o700 });
  }
  if (entry.type === 'SymbolicLink') {
    return new WriteEntry({ path: rel, type: 'SymbolicLink', mode, linkpath: entry.linkpath ?? '' });
  }
  const file = new WriteEntry({ path: rel, type: 'File', mode }, bytes);
  if (entry.mtime !== undefined) {
    const seconds = Math.floor(entry.mtime.getTime() / 1000);
    if (seconds >= 0 && seconds <= USTAR_MAX_MTIME_SECONDS) file.mtime = entry.mtime;
  }
  return file;
}

async function packAndroidTar(cleanEntries: WriteEntry[]): Promise<Buffer> {
  if (cleanEntries.length === 0) return Buffer.alloc(0);
  for (const entry of cleanEntries) {
    if (Buffer.byteLength(entry.path) <= TOYBOX_USTAR_MAX_BYTES) continue;
    const name = Buffer.from(entry.path);
    const split = name.lastIndexOf('/', USTAR_PREFIX_BYTES);
    if (split < 0 || name.length - split - 1 > TOYBOX_USTAR_MAX_BYTES) {
      throw invalidState('session state archive path exceeds Android ustar length limit');
    }
  }
  const stream = create({ noPax: true, preservePaths: true }, cleanEntries);
  return readStreamToBuffer(stream, MAX_STATE_UNCOMPRESSED_BYTES, 'Android app data');
}

export async function canonicalizeAndroidTar(rawTar: Buffer): Promise<Buffer> {
  if (rawTar.length === 0) return Buffer.alloc(0);
  assertRawTar(rawTar);
  const protectedKeys = buildKeySet(ANDROID_PROTECTED_PATHS, false);
  const cleanEntries: WriteEntry[] = [];
  const regularFiles = new Map<string, WriteEntry>();
  const symlinkKeys = new Set<string>();
  const symlinkTargets = new Map<WriteEntry, string>();
  let totalBytes = 0;

  for await (const entry of entries(rawTar, { strict: true })) {
    const rel = normalizeEntryPath(entry.path);
    const bytes = await entry.bytes();
    if (rel === '' && entry.type === 'Directory') continue;
    const type = entry.type === 'Link' ? 'File' : entry.type;
    if (!ALLOWED_TAR_TYPES.has(type) || !isSafeRelativePath(rel) || matchesPrefix(rel, protectedKeys, false)) {
      throw invalidState('Android tar contains an invalid entry');
    }
    let clean: WriteEntry;
    if (entry.type === 'Link') {
      const original = regularFiles.get(normalizeEntryPath(entry.linkpath ?? ''));
      if (!original) throw invalidState('Android tar hard link must point to an earlier regular file');
      clean = new WriteEntry(original, original.body);
      clean.path = rel;
    } else {
      clean = androidTarEntry(rel, entry, bytes);
      if (entry.type === 'File') regularFiles.set(rel, clean);
    }
    if (entry.type === 'SymbolicLink') {
      symlinkKeys.add(rel);
      const target = entry.linkpath ?? '';
      const resolved = internalSymlinkTarget(rel, target, protectedKeys, false);
      if (
        resolved === undefined ||
        Buffer.byteLength(rel, 'utf8') > TOYBOX_USTAR_MAX_BYTES ||
        Buffer.byteLength(target, 'utf8') > TOYBOX_USTAR_MAX_BYTES
      ) {
        continue;
      }
      symlinkTargets.set(clean, resolved);
    }
    totalBytes += clean.size;
    if (totalBytes > MAX_STATE_UNCOMPRESSED_BYTES) {
      throw invalidState('Android app data exceeds the session state limit');
    }
    cleanEntries.push(clean);
  }

  return packAndroidTar(cleanEntries.filter((entry) => {
    const target = symlinkTargets.get(entry);
    return target === undefined || !matchesPrefix(target, symlinkKeys, false);
  }));
}

export async function validateAndroidTar(tarBuffer: Buffer): Promise<Buffer> {
  if (tarBuffer.length === 0) return Buffer.alloc(0);
  return validateTarBuffer(tarBuffer, {
    protectedPaths: ANDROID_PROTECTED_PATHS,
    extractor: 'toybox',
  });
}
