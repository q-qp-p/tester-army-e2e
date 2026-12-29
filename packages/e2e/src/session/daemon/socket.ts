import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';
import { discoverConfig } from '../../config/load.ts';
import { ensurePrivateDir } from '../../internal/local-socket.ts';

export interface SessionScope {
  readonly scope: string;
  readonly configPath: string | undefined;
}

export interface SessionAddress {
  readonly id: string;
  readonly dir: string;
  readonly lock: string;
  readonly meta: string;
  readonly log: string;
}

const META_SUFFIX = '.meta.json';
const SCOPE_ID = /^[0-9a-f]{16}$/;
const WINDOWS_PIPE_PREFIX = String.raw`\\.\pipe\e2e-session-`;
const MAX_SOCKET_PATH_BYTES = process.platform === 'linux' ? 108 : 104;

const DaemonMetaSchema = z.object({
  id: z.string().regex(SCOPE_ID),
  pid: z.number().int().positive(),
  version: z.string().min(1),
  socket: z.string().min(1),
  token: z.string().min(1),
  cwd: z.string().min(1),
  scope: z.string().min(1),
  log: z.string().min(1),
  startedAt: z.string().min(1),
});

export type DaemonMeta = z.infer<typeof DaemonMetaSchema>;

export function resolveSessionScope(cwd: string, configPath?: string): SessionScope {
  const discovered = discoverConfig(cwd, configPath);
  if (discovered.configPath !== undefined) {
    const resolved = canonicalPath(discovered.configPath);
    return { scope: resolved, configPath: resolved };
  }
  const resolved = canonicalPath(cwd);
  return { scope: resolved, configPath: undefined };
}

function canonicalPath(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

export function ensureSessionDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env['E2E_SESSION_DIR'];
  let dir: string;
  if (override !== undefined && override.trim() !== '') {
    dir = path.resolve(override);
  } else if (process.platform === 'win32') {
    dir = path.join(env['LOCALAPPDATA'] ?? os.tmpdir(), 'e2e', 'sessions');
  } else {
    const uid = process.getuid?.();
    dir = path.join(os.tmpdir(), uid === undefined ? 'e2e-session' : `e2e-session-${uid}`);
  }
  return ensurePrivateDir(dir, { envVar: 'E2E_SESSION_DIR' });
}

export function sessionAddress(scope: string, env: NodeJS.ProcessEnv = process.env): SessionAddress {
  const dir = ensureSessionDir(env);
  const id = createHash('sha256').update(path.resolve(scope)).digest('hex').slice(0, 16);
  return {
    id,
    dir,
    lock: path.join(dir, `${id}.lock`),
    meta: path.join(dir, `${id}${META_SUFFIX}`),
    log: path.join(dir, `${id}-${process.pid}.log`),
  };
}

export function daemonSocketPath(address: SessionAddress): string {
  if (process.platform === 'win32') return `${WINDOWS_PIPE_PREFIX}${address.id}-${randomBytes(16).toString('hex')}`;
  const socket = path.join(address.dir, `${address.id}.sock`);
  const bytes = Buffer.byteLength(socket);
  if (bytes > MAX_SOCKET_PATH_BYTES) {
    throw new ConfigurationError(
      'INVALID_CONFIG',
      `session socket path ${socket} is ${bytes} bytes, over the ${MAX_SOCKET_PATH_BYTES}-byte Unix socket path limit; set E2E_SESSION_DIR to a shorter directory`,
    );
  }
  return socket;
}

export function generateDaemonToken(): string {
  return randomBytes(32).toString('hex');
}

export function writeDaemonMeta(metaPath: string, meta: DaemonMeta): void {
  const tmp = `${metaPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, metaPath);
}

export function readDaemonMeta(metaPath: string): DaemonMeta | undefined {
  try {
    const stat = fs.lstatSync(metaPath);
    if (!stat.isFile()) return undefined;
    const parsed = DaemonMetaSchema.safeParse(JSON.parse(fs.readFileSync(metaPath, 'utf8')));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export interface DaemonMetaEntry {
  readonly path: string;
  readonly lock: string;
  readonly meta: DaemonMeta;
}

export function listDaemonMetas(dir: string): readonly DaemonMetaEntry[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const metas: DaemonMetaEntry[] = [];
  for (const name of entries) {
    if (!name.endsWith(META_SUFFIX)) continue;
    const full = path.join(dir, name);
    const meta = readDaemonMeta(full);
    if (meta !== undefined) metas.push({ path: full, lock: path.join(dir, `${name.slice(0, -META_SUFFIX.length)}.lock`), meta });
  }
  return metas;
}

export function pruneScopeLogs(dir: string, id: string, keepLog?: string): void {
  const keep = keepLog === undefined ? undefined : path.resolve(keepLog);
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (!name.startsWith(`${id}-`) || !name.endsWith('.log')) continue;
    const full = path.join(dir, name);
    if (full === keep) continue;
    try {
      if (fs.lstatSync(full).isFile()) fs.rmSync(full, { force: true });
    } catch {
    }
  }
}

export function pruneStaleMeta(metaPath: string, lockPath: string, expected: DaemonMeta): void {
  let held: number;
  try {
    held = fs.openSync(lockPath, 'wx', 0o600);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'EEXIST') return;
    throw cause;
  }
  try {
    const current = readDaemonMeta(metaPath);
    if (current?.token !== expected.token) return;
    fs.rmSync(metaPath, { force: true });
    fs.rmSync(current.log, { force: true });
  } finally {
    fs.closeSync(held);
    fs.rmSync(lockPath, { force: true });
  }
}
