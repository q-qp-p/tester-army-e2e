import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPlainObject } from '@e2e-dev/core/lib/internal/options';
import { postBatch, type PostHogEvent } from './posthog.ts';
import { gitProjectId, type ProjectIdentity } from './project.ts';

const SENDER_TIMEOUT_MS = 5_000;
const PROJECT_SOURCES: ReadonlySet<string> = new Set(['root-commit', 'git-remote', 'ci-env']);
const ENTRY = fileURLToPath(import.meta.url);

function realPathOrSelf(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

export interface BackgroundBatch {
  readonly events: readonly PostHogEvent[];
  readonly cwd: string;
  readonly fallbackProject?: ProjectIdentity;
  readonly endpoint?: string;
}

function removeQuietly(filePath: string): void {
  try {
    rmSync(filePath, { force: true });
  } catch {
  }
}

function senderEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env['NODE_OPTIONS'];
  return env;
}

export function dispatchBatch(payload: BackgroundBatch): void {
  const tmpDir = path.resolve(os.tmpdir());
  const filePath = path.join(tmpDir, `e2e-telemetry-${randomBytes(8).toString('hex')}.json`);
  try {
    writeFileSync(filePath, JSON.stringify(payload), { mode: 0o600, flag: 'wx' });
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException | undefined)?.code !== 'EEXIST') removeQuietly(filePath);
    return;
  }
  try {
    const child = spawn(process.execPath, [realPathOrSelf(ENTRY), filePath], {
      cwd: tmpDir,
      env: senderEnv(),
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.on('error', () => removeQuietly(filePath));
    child.unref();
  } catch {
    removeQuietly(filePath);
  }
}

function isProjectIdentity(value: unknown): value is ProjectIdentity {
  if (!isPlainObject(value)) return false;
  return typeof value['id'] === 'string' && typeof value['source'] === 'string' && PROJECT_SOURCES.has(value['source']);
}

function isPostHogEvent(value: unknown): value is PostHogEvent {
  if (!isPlainObject(value)) return false;
  if (typeof value['event'] !== 'string' || typeof value['timestamp'] !== 'string') return false;
  if (!isPlainObject(value['properties']) || typeof value['properties']['distinct_id'] !== 'string') return false;
  return value['uuid'] === undefined || typeof value['uuid'] === 'string';
}

function parsePayload(raw: string): BackgroundBatch | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isPlainObject(parsed) || !Array.isArray(parsed['events']) || typeof parsed['cwd'] !== 'string') return undefined;
  const events = parsed['events'].filter(isPostHogEvent);
  if (events.length === 0) return undefined;
  const fallback = parsed['fallbackProject'];
  const fallbackProject = isProjectIdentity(fallback) ? { id: fallback.id, source: fallback.source } : undefined;
  const endpoint = typeof parsed['endpoint'] === 'string' ? parsed['endpoint'] : undefined;
  return {
    events,
    cwd: parsed['cwd'],
    ...(fallbackProject === undefined ? {} : { fallbackProject }),
    ...(endpoint === undefined ? {} : { endpoint }),
  };
}

function attachProject(events: readonly PostHogEvent[], project: ProjectIdentity | undefined): readonly PostHogEvent[] {
  if (project === undefined) return events;
  return events.map((event) => ({
    ...event,
    properties: {
      ...event.properties,
      project_id: project.id,
      project_id_source: project.source,
    },
  }));
}

async function deliver(filePath: string): Promise<void> {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } finally {
    removeQuietly(filePath);
  }
  const payload = parsePayload(raw);
  if (payload === undefined) return;
  const project = (await gitProjectId(payload.cwd)) ?? payload.fallbackProject;
  const events = attachProject(payload.events, project);
  await postBatch(events, {
    signal: AbortSignal.timeout(SENDER_TIMEOUT_MS),
    fetch,
    ...(payload.endpoint === undefined ? {} : { endpoint: payload.endpoint }),
  });
}

if (process.argv[1] !== undefined && realPathOrSelf(process.argv[1]) === realPathOrSelf(ENTRY)) {
  const filePath = process.argv[2];
  if (filePath !== undefined && filePath !== '') {
    void deliver(filePath).catch(() => undefined);
  }
}
