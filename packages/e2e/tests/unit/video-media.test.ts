import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { preparePair } from '../../src/expect/video-media.ts';

const { execute, eligible, stat, executable } = vi.hoisted(() => ({ execute: vi.fn(), eligible: vi.fn(), stat: vi.fn(), executable: vi.fn() }));
vi.mock('node:child_process', () => ({ execFile: execute }));
vi.mock('node:fs/promises', () => ({ lstat: stat, stat: executable }));
vi.mock('@e2e-dev/core/lib/run/recordings', () => ({ recordedVideoInfo: eligible }));

const reference = { videos: [], start: 0 };
const candidate = { videos: [], start: 40 };
const ffmpeg = path.resolve('trusted tools', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
const ffprobe = path.resolve('trusted tools', process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
const clip = Buffer.from('silent clip');
const left = { file: '/left.webm', capturedMs: 400, hasAppSecrets: false };
const right = { ...left, file: '/right.webm' };

function probe(times = [0, 40, 80, 120, 160, 200, 240], width = 800, height = 480) {
  return Buffer.from(JSON.stringify({
    streams: [{ width, height }],
    frames: times.map(ms => ({ best_effort_timestamp_time: String(ms / 1000) })),
  }));
}

function outputs(...results: (Buffer | Error | string)[]) {
  execute.mockImplementation((_program, _args, _options, done) => {
    const next = results.shift();
    if (next === undefined) throw new Error('Unexpected subprocess');
    if (next instanceof Error) done(next);
    else done(null, Buffer.from(next));
    return {};
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('E2E_FFMPEG_PATH', ffmpeg);
  eligible.mockImplementation(videos => videos === reference.videos ? left : right);
  stat.mockResolvedValue({ isFile: () => true, size: 1 });
  executable.mockResolvedValue({ isFile: () => true });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

it.each([ffprobe, ffmpeg])('cancels %s when the video assertion ends', async tool => {
  const controller = new AbortController();
  const reasons: unknown[] = [];
  execute.mockImplementation((program, _args, options, done) => {
    expect(options.signal.aborted).toBe(false);
    if (program === tool) {
      controller.abort();
      reasons.push(options.signal.reason);
      done(new Error('private tool details'));
    } else {
      done(null, probe());
    }
    return {};
  });

  await expect(preparePair(reference, candidate, 200, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(reasons.length).toBeGreaterThan(0);
  expect(reasons.every(reason => reason === controller.signal.reason)).toBe(true);
  expect(execute.mock.calls.at(-1)?.[0]).toBe(tool);
});

it('never starts a media tool if the phase ends during file checks', async () => {
  const controller = new AbortController();
  stat.mockImplementation(async () => {
    controller.abort();
    return { isFile: () => true, size: 1 };
  });
  await expect(preparePair(reference, candidate, 200, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(execute).not.toHaveBeenCalled();
});

it('requires an explicit installation before starting any tool', async () => {
  const invalid = [undefined, '', 'ffmpeg', path.join('bin', 'ffmpeg')];
  if (process.platform === 'win32') invalid.push('C:ffmpeg.exe', '\\bin\\ffmpeg.exe');
  for (const value of invalid) {
    vi.stubEnv('E2E_FFMPEG_PATH', value);
    outputs(probe(), probe(), clip);
    await expect(preparePair(reference, candidate, 200)).rejects.toThrow(/E2E_FFMPEG_PATH/);
    expect(executable).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  }
});

it('rejects a directory or missing encoder before selecting a probe', async () => {
  executable.mockResolvedValueOnce({ isFile: () => false }).mockRejectedValueOnce(new Error('private path'));
  for (const value of [path.dirname(ffmpeg) + path.sep, ffmpeg]) {
    vi.stubEnv('E2E_FFMPEG_PATH', value);
    outputs(probe(), probe(), 'silent');
    await expect(preparePair(reference, candidate, 200)).rejects.toThrow(
      /^Video review: set E2E_FFMPEG_PATH to the absolute path of an ffmpeg executable with ffprobe in the same directory\.$/,
    );
    expect(execute).not.toHaveBeenCalled();
  }
});

it('uses only the selected installation even if PATH or the setting changes', async () => {
  vi.stubEnv('PATH', path.resolve('other tools'));
  outputs(probe(), probe(), clip);
  const pending = preparePair(reference, candidate, 200);
  vi.stubEnv('E2E_FFMPEG_PATH', path.resolve('other tools', 'ffmpeg'));
  await expect(pending).resolves.toMatchObject({ bytes: clip });
  expect(executable).toHaveBeenCalledWith(ffmpeg);
  expect(execute.mock.calls.map(([program]) => program)).toEqual([ffprobe, ffprobe, ffmpeg]);
  for (const [, , options] of execute.mock.calls) expect(options.env).toEqual({ SystemRoot: process.env.SystemRoot });
});

it('selects the two requested windows and removes audio and metadata from native review', async () => {
  outputs(probe(), probe(), 'silent');
  await expect(preparePair(reference, candidate, 200)).resolves.toEqual({ bytes: Buffer.from('silent'), width: 1600, height: 480 });
  const [tool, args, options] = execute.mock.calls[2]!;
  expect(tool).toBe(ffmpeg);
  expect(args).toEqual(expect.arrayContaining(['-an', '-map_metadata', '-1', 'libx264', 'mp4', '/left.webm', '/right.webm']));
  expect(eligible).toHaveBeenCalledWith(reference.videos);
  expect(options.shell).toBeUndefined();
});

it.each([
  ['late start', [40, 80, 120, 160, 200], '0 from 0 to 40 ms'],
  ['truncated end', [0, 40, 80, 120], '0 from 160 to 200 ms'],
  ['single missing frame', [0, 40, 120, 160, 200], '0 from 80 to 120 ms'],
  ['extra frame', [0, 40, 60, 80, 120, 160, 200], '2 from 40 to 80 ms'],
] as const)('refuses a %s before encoding', async (_, times, found) => {
  outputs(probe([...times]));
  await expect(preparePair(reference, candidate, 200)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining(`the recording has ${found}`) });
  expect(execute).toHaveBeenCalledOnce();
});

it.each([
  ['backwards', [0, 40, 35, 120, 160, 200]],
  ['repeated', [0, 40, 40, 120, 160, 200]],
] as const)('refuses %s frame times', async (_, times) => {
  outputs(probe([...times]));
  await expect(preparePair(reference, candidate, 200)).rejects.toThrow('frame times that do not increase');
  expect(execute).toHaveBeenCalledOnce();
});

it('checks each window against the unpadded span including its offset', async () => {
  for (const capturedMs of [Number.NaN, -1, 239]) {
    eligible.mockReturnValue({ ...right, capturedMs });
    await expect(preparePair(candidate, candidate, 200)).rejects.toThrow('continuous coverage');
    expect(execute).not.toHaveBeenCalled();
  }
  eligible.mockReturnValue({ ...right, capturedMs: 240 });
  outputs(probe(), probe(), clip);
  await expect(preparePair(candidate, candidate, 200)).resolves.toMatchObject({ bytes: clip });
});

it('checks dimensions before combining recordings', async () => {
  outputs(probe(), probe(undefined, 801));
  await expect(preparePair(reference, candidate, 200)).rejects.toThrow('equal recording dimensions');
});

it.each([
  [probe(undefined, 1281), 'up to 1280x720, and this one is 1281x480. Record a smaller size with web({ screencast: { size } })'],
  [probe(undefined, 390, 844), 'this one is 390x844'],
  [probe(Array.from({ length: 501 }, (_, i) => i * 40)), 'up to 500 frames, about 19 seconds, and this one has 501'],
])('says which recording limit was passed (%#)', async (metadata, message) => {
  outputs(metadata);
  await expect(preparePair(reference, candidate, 200)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining(message) });
});

it('hides the path of a recording that disappears', async () => {
  stat.mockRejectedValue(new Error("ENOENT: '/private/recording.webm'"));
  await expect(preparePair(reference, candidate, 200)).rejects.toThrow(/^Video review requires a regular WebM up to 32 MiB\.$/);
});

it('rejects a recording replaced while FFmpeg reads it', async () => {
  eligible.mockReturnValueOnce(left).mockReturnValueOnce(right).mockReturnValueOnce(undefined);
  outputs(probe(), probe(), 'changed');
  await expect(preparePair(reference, candidate, 200)).rejects.toThrow('altered recording');
});

it('checks the candidate for newly known secrets after encoding', async () => {
  eligible.mockReturnValueOnce(left).mockReturnValueOnce(right).mockReturnValueOnce(left)
    .mockReturnValueOnce({ ...right, hasAppSecrets: true });
  outputs(probe(), probe(), 'encoded');
  await expect(preparePair(reference, candidate, 200)).rejects.toThrow('process with known app secrets');
  expect(execute).toHaveBeenCalledTimes(3);
});

it('keeps malformed probe output out of the error', async () => {
  outputs('{"frames": private diagnostic');
  await expect(preparePair(reference, candidate, 200)).rejects.toThrow(/^Video review: ffprobe returned invalid JSON\.$/);
});

it('identifies a missing executable without disclosing its path', async () => {
  const missing = Object.assign(new Error('/private/recording'), { code: 'ENOENT' });
  outputs(missing);
  await expect(preparePair(reference, candidate, 200)).rejects.toThrow(/^Video review: ffprobe was not found\.$/);
  outputs(probe(), probe(), missing);
  await expect(preparePair(reference, candidate, 200)).rejects.toThrow(/^Video review: ffmpeg was not found\.$/);
});

it.each([
  [{ killed: true, signal: 'SIGTERM' }, 'timed out after 15 seconds'],
  [{ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }, 'exceeded the output limit'],
] as const)('distinguishes subprocess limits without exposing diagnostics (%j)', async (details, reason) => {
  outputs(probe(), probe(), Object.assign(new Error('private recording'), details));
  await expect(preparePair(reference, candidate, 200)).rejects.toMatchObject({ code: 'ACTION_FAILED', message: `Video review: ffmpeg ${reason}.` });
});

it('does not expose subprocess diagnostics or accept empty output', async () => {
  outputs(probe(), probe(), new Error('private recording'));
  await expect(preparePair(reference, candidate, 200)).rejects.toThrow(/^Video review: ffmpeg failed\. Use an ffmpeg build with libx264 and libvpx-vp9, and check the recording\.$/);
  outputs(probe(), probe(), '');
  await expect(preparePair(reference, candidate, 200)).rejects.toThrow('ffmpeg returned no video');
});

it.each([0, 160, 201, 200.5, 10_040])('refuses an invalid duration of %d ms without reading a file', async duration => {
  await expect(preparePair(reference, candidate, duration)).rejects.toThrow('duration');
  expect(eligible).not.toHaveBeenCalled();
});

it('rejects a file or clock outside the supported recording bounds', async () => {
  for (const start of [0.5, Number.NaN, -1]) await expect(preparePair({ ...reference, start }, candidate, 200)).rejects.toThrow('start');
  eligible.mockReturnValue({ ...left, file: '/video.mp4' });
  await expect(preparePair(reference, candidate, 200)).rejects.toThrow('from an HTTP(S) app');
  eligible.mockReturnValue(left);
  stat.mockResolvedValue({ isFile: () => true, size: 32 * 1024 * 1024 + 1 });
  await expect(preparePair(reference, candidate, 200)).rejects.toThrow('32 MiB');
  expect(execute).not.toHaveBeenCalled();
  stat.mockResolvedValue({ isFile: () => true, size: 32 * 1024 * 1024 });
  outputs(probe(), probe(), 'ok');
  await expect(preparePair(reference, candidate, 200)).resolves.toEqual({ bytes: Buffer.from('ok'), width: 1600, height: 480 });
});

it('ignores missing frames outside the requested window', async () => {
  const offset = { ...reference, start: 200 };
  const metadata = probe([0, 200, 240, 280, 320, 360, 560]);
  outputs(metadata, metadata, 'native');
  await expect(preparePair(offset, offset, 200)).resolves.toEqual({ bytes: Buffer.from('native'), width: 1600, height: 480 });
});
