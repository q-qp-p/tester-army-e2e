import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { EngineError, InfrastructureError, raceAbort } from '@e2e-dev/core/engine';
import { pinnedFfmpeg, type FfmpegDownload } from '@e2e-dev/dom';

type Env = Readonly<Record<string, string | undefined>>;

let systemFfmpeg: string | null | undefined;

function encodesVp9(executable: string): boolean {
  const result = spawnSync(executable, ['-hide_banner', '-encoders'], { encoding: 'utf8', timeout: 10_000 });
  return result.status === 0 && result.stdout.includes('libvpx-vp9');
}

const DOWNLOAD_TIMEOUT_MS = 300_000;

let downloading: Promise<string> | undefined;

export async function ensureFfmpeg(env: Env, signal: AbortSignal): Promise<string> {
  const configured = env['E2E_FFMPEG_PATH'];
  if (configured !== undefined && configured !== '') return configured;
  const { executable: cached, platform, download: pinned } = pinnedFfmpeg(env);
  if (existsSync(cached)) return cached;
  if (systemFfmpeg === undefined) systemFfmpeg = encodesVp9('ffmpeg') ? 'ffmpeg' : null;
  if (systemFfmpeg !== null) return systemFfmpeg;
  if (pinned === undefined) {
    throw new EngineError('UNSUPPORTED_CAPABILITY', `recording video needs an ffmpeg with libvpx-vp9, and none is pinned for ${platform}: set E2E_FFMPEG_PATH`, { retryable: false });
  }
  downloading ??= download(pinned, cached).finally(() => {
    downloading = undefined;
  });
  return await raceAbort(downloading, signal, 'downloading ffmpeg');
}

async function download({ url, sha256 }: FfmpegDownload, target: string): Promise<string> {
  const failed = (why: string, cause?: unknown): InfrastructureError =>
    new InfrastructureError('ELECTRON_INSTALL_FAILED', `downloading ffmpeg for video recording from ${url} failed: ${why}; set E2E_FFMPEG_PATH to an ffmpeg with libvpx-vp9`, { cause });
  const deadline = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  let archive: Buffer;
  try {
    const response = await fetch(url, { redirect: 'follow', signal: deadline });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    archive = Buffer.from(await response.arrayBuffer());
  } catch (cause) {
    if (deadline.aborted) throw failed(`it took longer than ${String(DOWNLOAD_TIMEOUT_MS / 1000)} seconds`, cause);
    throw failed(cause instanceof Error ? cause.message : String(cause), cause);
  }
  const actual = createHash('sha256').update(archive).digest('hex');
  if (actual !== sha256) throw failed(`its SHA-256 is ${actual}, not the pinned ${sha256}`);
  mkdirSync(path.dirname(target), { recursive: true });
  const staged = `${target}.${process.pid}.tmp`;
  try {
    writeFileSync(staged, gunzipSync(archive));
    chmodSync(staged, 0o755);
    renameSync(staged, target);
  } catch (cause) {
    rmSync(staged, { force: true });
    if (!existsSync(target)) throw failed(cause instanceof Error ? cause.message : String(cause), cause);
  }
  return target;
}
