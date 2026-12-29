import { execFile } from 'node:child_process';
import { lstat, stat } from 'node:fs/promises';
import path from 'node:path';
import { AgentError } from '@e2e-dev/core/lib/agent/error';
import { ConfigurationError, TestError } from '@e2e-dev/core/lib/internal/errors';
import { recordedVideoInfo } from '@e2e-dev/core/lib/run/recordings';
import type { RecordedVideo } from '@e2e-dev/core/lib/types';
import { z } from 'zod';
import type { VideoWindow } from '../types/video-review.ts';

const metadata = z.object({
  streams: z.tuple([z.object({ width: z.number().int().positive(), height: z.number().int().positive() })]),
  frames: z.array(z.object({ best_effort_timestamp_time: z.string().trim().min(1).transform(Number).pipe(z.number().nonnegative()) })).min(2),
});

const MAX_FRAMES = 500;

const FRAME_MS = 40;

const TOOL_TIMEOUT_MS = 15_000;

function invalid(message: string): TestError {
  return new TestError('INVALID_ARGUMENT', `Video review ${message}`);
}

function toolFailure(tool: string, error: { readonly code?: unknown; readonly killed?: boolean | undefined }): Error {
  if (error.code === 'ENOENT') return new ConfigurationError('UNSUPPORTED_CAPABILITY', `Video review: ${tool} was not found.`);
  if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return new TestError('ACTION_FAILED', `Video review: ${tool} exceeded the output limit.`);
  if (error.killed) return new TestError('ACTION_FAILED', `Video review: ${tool} timed out after ${TOOL_TIMEOUT_MS / 1000} seconds.`);
  return new TestError('ACTION_FAILED', `Video review: ${tool} failed. Use an ffmpeg build with libx264 and libvpx-vp9, and check the recording.`);
}

function run(tool: string, program: string, args: string[], signal?: AbortSignal): Promise<Buffer> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = execFile(program, args, {
      encoding: 'buffer', signal, timeout: TOOL_TIMEOUT_MS, maxBuffer: 36_000_000, windowsHide: true,
      env: { SystemRoot: process.env.SystemRoot },
    }, (error, stdout) => {
      if (signal?.aborted) reject(signal.reason);
      else if (error) reject(toolFailure(tool, error));
      else resolve(stdout);
    });
    child.stdin?.end();
  });
}

function input(file: string): string[] {
  return ['-protocol_whitelist', 'file', '-f', 'matroska,webm', '-threads', '1', '-i', file];
}

function uploadableRecording(videos: readonly RecordedVideo[]) {
  const recording = recordedVideoInfo(videos);
  if (recording?.hasAppSecrets) {
    throw new AgentError('POLICY_DENIED', 'Video review cannot upload video from a process with known app secrets. Run this test on its own, with a config that has no secrets or app password.');
  }
  return recording;
}

function sourceWindow({ videos, start }: VideoWindow, durationMs: number) {
  if (!Number.isSafeInteger(start) || start < 0) throw invalid('needs a nonnegative integer start, in milliseconds.');
  const recording = uploadableRecording(videos);
  if (!recording?.file.endsWith('.webm')) throw invalid('requires the unchanged array screen.stopRecording() returned, with one WebM the web engine recorded from an HTTP(S) app.');
  const { file, capturedMs } = recording;
  const end = start + durationMs;
  if (!Number.isFinite(capturedMs) || end > capturedMs) {
    throw invalid('needs continuous coverage up to the end of each window. Keep recording until then.');
  }
  return { videos, file, start, end };
}

type SourceWindow = ReturnType<typeof sourceWindow>;

function framesInWindow(times: readonly number[], start: number, end: number): { first: number; end: number } {
  if (times.some((time, i) => i > 0 && time <= times[i - 1]!)) throw invalid('cannot use a recording with frame times that do not increase.');
  for (let from = start; from < end; from += FRAME_MS) {
    const found = times.filter(time => time >= from && time < from + FRAME_MS).length;
    if (found !== 1) {
      throw invalid(`needs a 25 fps recording, one frame every ${FRAME_MS} ms of each window, and the recording has ${found} from ${from} to ${from + FRAME_MS} ms.`);
    }
  }
  const first = times.findIndex(time => time >= start);
  return { first, end: first + (end - start) / FRAME_MS };
}

async function inspect({ videos, file, start, end }: SourceWindow, ffprobe: string, signal?: AbortSignal) {
  const info = await lstat(file).catch(() => undefined);
  if (!info?.isFile() || info.size > 32 * 1024 * 1024) throw invalid('requires a regular WebM up to 32 MiB.');
  const bytes = await run('ffprobe', ffprobe, [
    '-v', 'error', '-select_streams', 'v', '-show_entries', 'frame=best_effort_timestamp_time:stream=width,height',
    '-of', 'json', ...input(file),
  ], signal);
  let data: unknown;
  try {
    data = JSON.parse(bytes.toString());
  } catch {
    throw new TestError('ACTION_FAILED', 'Video review: ffprobe returned invalid JSON.');
  }
  const parsed = metadata.safeParse(data);
  if (!parsed.success) throw invalid('requires one readable video stream with at least two frames.');
  const { streams: [stream], frames } = parsed.data;
  if (stream.width > 1280 || stream.height > 720) {
    throw invalid(`accepts recordings up to 1280x720, and this one is ${stream.width}x${stream.height}. Record a smaller size with web({ screencast: { size } }).`);
  }
  if (frames.length > MAX_FRAMES) {
    throw invalid(`accepts recordings up to ${MAX_FRAMES} frames, about 19 seconds, and this one has ${frames.length}. Start recording just before the action.`);
  }
  const times = frames.map(frame => Math.round(frame.best_effort_timestamp_time * 1000));
  return { videos, file, ...framesInWindow(times, start, end), ...stream };
}

async function encoderTools() {
  const ffmpeg = process.env.E2E_FFMPEG_PATH ?? '';
  const absolute = path.isAbsolute(ffmpeg) && (process.platform !== 'win32' || path.parse(ffmpeg).root.length > 1);
  const encoder = absolute ? await stat(ffmpeg).catch(() => undefined) : undefined;
  if (!encoder?.isFile()) {
    throw new ConfigurationError('UNSUPPORTED_CAPABILITY', 'Video review: set E2E_FFMPEG_PATH to the absolute path of an ffmpeg executable with ffprobe in the same directory.');
  }
  const ffprobe = path.format({ dir: path.dirname(ffmpeg), base: process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe' });
  return { ffmpeg, ffprobe };
}

export async function preparePair(reference: VideoWindow, candidate: VideoWindow, durationMs: number, signal?: AbortSignal) {
  if (!Number.isInteger(durationMs) || durationMs < 200 || durationMs > 10_000 || durationMs % FRAME_MS !== 0) {
    throw invalid('needs a duration of 200 to 10000 ms in 40 ms steps.');
  }
  const before = sourceWindow(reference, durationMs);
  const after = sourceWindow(candidate, durationMs);
  const { ffmpeg, ffprobe } = await encoderTools();
  const left = await inspect(before, ffprobe, signal);
  const right = await inspect(after, ffprobe, signal);
  if (left.width !== right.width || left.height !== right.height) throw invalid('requires equal recording dimensions.');
  const filter = [left, right].map((side, i) =>
    `[${i}:v]trim=start_frame=${side.first}:end_frame=${side.end},settb=1/25,setpts=N,setsar=1[v${i}]`,
  );
  const oddHeight = left.height % 2;
  const evenHeightPadding = oddHeight === 1 ? ',format=yuv444p,pad=iw:ih+1' : '';
  filter.push(`[v0][v1]hstack=shortest=1${evenHeightPadding}[pair]`);
  const bytes = await run('ffmpeg', ffmpeg, [
    '-v', 'error', '-nostdin', '-xerror', '-copyts', ...input(left.file), ...input(right.file), '-filter_complex_threads', '1',
    '-filter_complex', filter.join(';'), '-map', '[pair]', '-an', '-map_metadata', '-1', '-map_chapters', '-1', '-threads', '2',
    '-r', '25', '-frames:v', String(durationMs / FRAME_MS), '-c:v', 'libx264', '-crf', '18', '-bf', '0', '-preset', 'superfast', '-maxrate', '24M', '-bufsize', '12M',
    '-pix_fmt', 'yuv420p', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', 'pipe:1',
  ], signal);
  if ([left, right].some(side => uploadableRecording(side.videos)?.file !== side.file)) throw invalid('cannot use an altered recording.');
  if (!bytes.length) throw new TestError('ACTION_FAILED', 'Video review: ffmpeg returned no video.');
  return { bytes, width: left.width * 2, height: left.height + oddHeight };
}
