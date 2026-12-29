import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { preparePair } from '../../src/expect/video-media.ts';

vi.mock('@e2e-dev/core/lib/run/recordings', () => ({
  recordedVideoInfo: ([video]: [{ path: string }]) => ({
    file: video.path, capturedMs: 1000, hasAppSecrets: false,
  }),
}));

const suffix = process.platform === 'win32' ? '.exe' : '';
const ffmpeg = process.env.E2E_FFMPEG_PATH || (process.env.PATH ?? '').split(path.delimiter)
  .filter(dir => path.isAbsolute(dir)).map(dir => path.join(dir, `ffmpeg${suffix}`)).find(existsSync) || '';
const ffprobe = path.join(path.dirname(ffmpeg), `ffprobe${suffix}`);
const encoders = path.isAbsolute(ffmpeg) ? spawnSync(ffmpeg, ['-v', 'error', '-encoders'], { encoding: 'utf8' }).stdout ?? '' : '';
const webm = encoders.includes('libvpx-vp9') && spawnSync(ffprobe, ['-version']).status === 0;
const supported = webm && /\blibx264\b/.test(encoders);

if (process.env.E2E_REQUIRE_VIDEO_TOOLS === '1' && !supported) {
  throw new Error('Media tests require FFmpeg with libvpx-vp9 and libx264, and ffprobe.');
}

it.skipIf(!supported).each([120, 119])('omits out-of-window chapters and encodes a 200x%i pair', async height => {
  const dir = mkdtempSync(path.join(tmpdir(), 'e2e-encode-'));
  try {
    vi.stubEnv('E2E_FFMPEG_PATH', ffmpeg);
    const file = path.join(dir, 'recording.webm');
    const title = 'outside-the-window';
    execFileSync(ffmpeg, [
      '-v', 'error', '-f', 'lavfi', '-i', `testsrc=size=200x${height}:rate=25:duration=1,format=yuv420p,lutyuv=y=235:u=128:v=128`,
      '-f', 'ffmetadata', '-i', 'pipe:0', '-map', '0:v', '-map_chapters', '1',
      '-c:v', 'libvpx-vp9', '-speed', '8', '-threads', '1', file,
    ], { input: `;FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=620\nEND=800\ntitle=${title}\n` });
    const inspect = (input: Buffer | string) => JSON.parse(execFileSync(ffprobe, [
      '-v', 'error', '-count_frames', '-show_entries', 'stream=width,height,nb_read_frames:chapter_tags=title',
      '-of', 'json', typeof input === 'string' ? input : 'pipe:0',
    ], { encoding: 'utf8', input: typeof input === 'string' ? undefined : input }));
    expect(inspect(file)).toMatchObject({ streams: [{ width: 200, height }], chapters: [{ tags: { title } }] });
    const side = { videos: [{ path: file, startedAt: new Date(0).toISOString() }], start: 0 };
    const { bytes: clip, width, height: rows } = await preparePair(side, side, 200);
    expect([width, rows]).toEqual([400, 120]);
    expect(clip.includes(title)).toBe(false);
    expect(inspect(clip)).toMatchObject({ streams: [{ width: 400, height: 120, nb_read_frames: '5' }], chapters: [] });
    const gray = execFileSync(ffmpeg, [
      '-v', 'error', '-i', 'pipe:0', '-frames:v', '1', '-pix_fmt', 'gray', '-f', 'rawvideo', 'pipe:1',
    ], { input: clip });
    expect(gray).toHaveLength(400 * 120);
    expect(gray.subarray(0, 400 * height).every(pixel => pixel > 220)).toBe(true);
    expect(gray.subarray(400 * height).every(pixel => pixel < 30)).toBe(true);
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});

it.skipIf(!supported)('puts the reference on the left and starts each side at its own time', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'e2e-encode-'));
  try {
    vi.stubEnv('E2E_FFMPEG_PATH', ffmpeg);
    const turnsBlackAt = (seconds: number, start: number) => {
      const file = path.join(dir, `${start}.webm`);
      execFileSync(ffmpeg, [
        '-v', 'error', '-f', 'lavfi', '-i', `color=white:size=200x120:rate=25:duration=1,drawbox=color=black:t=fill:enable='gte(t,${seconds})'`,
        '-c:v', 'libvpx-vp9', '-speed', '8', '-threads', '1', file,
      ]);
      return { videos: [{ path: file, startedAt: new Date(0).toISOString() }] as const, start };
    };
    const { bytes } = await preparePair(turnsBlackAt(0.4, 320), turnsBlackAt(0.6, 480), 200);
    const gray = execFileSync(ffmpeg, ['-v', 'error', '-i', 'pipe:0', '-pix_fmt', 'gray', '-f', 'rawvideo', 'pipe:1'], { input: bytes });
    const shade = (frame: number, x: number) => gray[frame * 400 * 120 + 60 * 400 + x]! > 128 ? 'W' : 'b';
    expect(Array.from({ length: 5 }, (_, frame) => shade(frame, 100) + shade(frame, 300))).toEqual(['WW', 'WW', 'bW', 'bb', 'bb']);
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});

describe.skipIf(!supported)('source frames in the comparison clip', () => {
  const FLASH_MS = 200;
  let dir: string;
  let plain: string;
  let flash: string;
  let gap: string;

  const record = (name: string, filter = '', rate = 25) => {
    const file = path.join(dir, `${name}.webm`);
    execFileSync(ffmpeg, [
      '-v', 'error', '-f', 'lavfi', '-i', `color=white:size=200x120:rate=${rate}:duration=1${filter}`,
      '-c:v', 'libvpx-vp9', '-speed', '8', '-threads', '1', file,
    ]);
    return file;
  };
  const side = (file: string, start: number) => ({ videos: [{ path: file, startedAt: new Date(0).toISOString() }] as const, start });
  const read = ({ bytes }: { bytes: Buffer }) => {
    const gray = execFileSync(ffmpeg, ['-v', 'error', '-i', 'pipe:0', '-pix_fmt', 'gray', '-f', 'rawvideo', 'pipe:1'], { input: bytes });
    const shades = (x: number) => Array.from({ length: gray.length / (400 * 120) }, (_, frame) => gray[frame * 400 * 120 + 60 * 400 + x]! > 128 ? 'W' : 'B').join('');
    const { frames } = JSON.parse(execFileSync(ffprobe, [
      '-v', 'error', '-show_entries', 'frame=best_effort_timestamp_time', '-of', 'json', 'pipe:0',
    ], { encoding: 'utf8', input: bytes })) as { frames: { best_effort_timestamp_time: string }[] };
    return { reference: shades(100), candidate: shades(300), times: frames.map(frame => Math.round(Number(frame.best_effort_timestamp_time) * 1000)) };
  };

  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'e2e-frames-'));
    plain = record('plain');
    flash = record('flash', `,drawbox=color=black:t=fill:enable='eq(n,${FLASH_MS / 40})'`);
    gap = record('gap', `,select='not(between(n,2,3))'`);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  beforeEach(() => vi.stubEnv('E2E_FFMPEG_PATH', ffmpeg));
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    [0, 'WWWWW'],
    [39, 'WWWWB'],
    [40, 'WWWWB'],
    [201, 'WWWWW'],
  ])('keeps exactly the frames recorded from %i ms until the window ends', async (start, shades) => {
    const times = [0, 40, 80, 120, 160];
    expect(read(await preparePair(side(plain, 0), side(flash, start), 200))).toEqual({ reference: 'WWWWW', candidate: shades, times });
    expect(read(await preparePair(side(flash, start), side(plain, 0), 200))).toEqual({ reference: shades, candidate: 'WWWWW', times });
  });

  it('refuses a recording with missing frames instead of repeating the last one', async () => {
    const message = 'the recording has 0 from 80 to 120 ms';
    await expect(preparePair(side(plain, 0), side(gap, 0), 200)).rejects.toThrow(message);
    await expect(preparePair(side(gap, 0), side(plain, 0), 200)).rejects.toThrow(message);
  });

  it('reviews a 24 fps recording only in a window where every 40 ms has a frame', async () => {
    const hosted = side(record('hosted', '', 24), 0);
    expect(read(await preparePair(hosted, hosted, 200)).times).toEqual([0, 40, 80, 120, 160]);
    await expect(preparePair(hosted, hosted, 1000)).rejects.toThrow('needs a 25 fps recording, one frame every 40 ms of each window, and the recording has 0 from 960 to 1000 ms');
  });

  it('accepts missing frames outside the window', async () => {
    expect(read(await preparePair(side(gap, 160), side(plain, 39), 200))).toMatchObject({ reference: 'WWWWW', candidate: 'WWWWW' });
  });
});
