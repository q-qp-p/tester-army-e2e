import { spawnSync } from 'node:child_process';
import { existsSync, globSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, inject, it, vi } from 'vitest';
import type { RecordedVideo } from '@e2e-dev/core';
import { expect } from 'e2e';
import { dataUrl, launchApp, SHOWN, SHOWN_MS, tempFolder } from './app.ts';

const FFMPEG = inject('ffmpeg');

const page = (title: string, colour: string) => JSON.stringify(dataUrl(`<title>${title}</title><body style="margin:0;background:${colour}">`));

const TWO_WINDOWS = `app.whenReady().then(async () => {
  await new BrowserWindow({ show: ${SHOWN}, width: 300, height: 200 }).loadURL(${page('One', 'rgb(255,0,0)')});
  await new BrowserWindow({ show: ${SHOWN}, width: 300, height: 200 }).loadURL(${page('Two', 'rgb(0,0,255)')});
});`;

afterEach(() => {
  vi.unstubAllEnvs();
});

async function record(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function fileOf(videos: readonly RecordedVideo[]): string {
  expect(videos).toHaveLength(1);

  const [video] = videos;

  if (video === undefined || !('path' in video)) {
    throw new Error('the recording made no video file');
  }

  return video.path;
}

function encoder(body: string): { readonly script: string; readonly pathFile: string } {
  const folder = tempFolder();
  const pathFile = path.join(folder, 'output');
  const script = path.join(folder, 'ffmpeg.sh');
  writeFileSync(script, `#!/bin/sh\nfor output; do :; done\nprintf '%s' "$output" > ${JSON.stringify(pathFile)}\n: > "$output"\n${body}\n`, { mode: 0o755 });

  return { script, pathFile };
}

function recordedOutput(pathFile: string): string {
  expect(existsSync(pathFile)).toBe(true);
  const output = readFileSync(pathFile, 'utf8');
  expect(output).toMatch(/\.webm$/);

  return output;
}

function frameColours(file: string): (readonly [number, number, number])[] {
  const { stdout, stderr, status } = spawnSync(FFMPEG, ['-v', 'error', '-i', file, '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { maxBuffer: 16 * 1024 * 1024 });

  expect(status, `${FFMPEG} could not decode ${file}: ${String(stderr)}`).toBe(0);

  const frames: (readonly [number, number, number])[] = [];

  for (let at = 0; at + 2 < stdout.length; at += 3) {
    const [red = 0, green = 0, blue = 0] = stdout.subarray(at, at + 3);
    frames.push([red, green, blue]);
  }

  return frames;
}

describe('video', () => {
  it('records the active window, and the next one made active, into one video', async () => {
    await using context = await launchApp(TWO_WINDOWS);
    await context.app.open();
    const two = await context.waitForScreen({ title: 'Two' });

    await context.screen.startRecording();
    await record(400);
    await two.activate();
    await record(400);
    const file = fileOf(await context.screen.stopRecording());
    const frames = frameColours(file);

    expect(frames.length).toBeGreaterThan(20);

    const [first] = frames;
    const last = frames.at(-1);

    expect(first?.[0]).toBeGreaterThan(180);
    expect(first?.[2]).toBeLessThan(80);
    expect(last?.[0]).toBeLessThan(80);
    expect(last?.[2]).toBeGreaterThan(180);
  });

  it('records a window larger than the first one as a new video at its own size', async () => {
    await using context = await launchApp(`require('electron').Menu.setApplicationMenu(null);
app.whenReady().then(async () => {
  await new BrowserWindow({ show: ${SHOWN}, width: 200, height: 120, useContentSize: true }).loadURL(${page('Small', 'rgb(255,0,0)')});
  await new BrowserWindow({ show: ${SHOWN}, width: 400, height: 300, useContentSize: true }).loadURL(${page('Large', 'rgb(0,0,255)')});
});`);
    await context.app.open();
    const large = await context.waitForScreen({ title: 'Large' });

    await context.screen.startRecording();
    await record(400);
    await large.activate();
    await record(400);
    const videos = await context.screen.stopRecording();
    const sizes = videos.map((video) => {
      if (!('path' in video)) throw new Error('the recording made no video file');
      const { stderr } = spawnSync(FFMPEG, ['-i', video.path]);
      return /Video:.*?, (\d+)x(\d+)/.exec(String(stderr))?.slice(1).map(Number);
    });

    expect(sizes).toEqual([[200, 120], [400, 300]]);
  });

  it('keeps one video when the next window is only a little larger', async () => {
    await using context = await launchApp(`require('electron').Menu.setApplicationMenu(null);
app.whenReady().then(async () => {
  await new BrowserWindow({ show: ${SHOWN}, width: 400, height: 300, useContentSize: true }).loadURL(${page('First', 'rgb(255,0,0)')});
  await new BrowserWindow({ show: ${SHOWN}, width: 440, height: 330, useContentSize: true }).loadURL(${page('Second', 'rgb(0,0,255)')});
});`);
    await context.app.open();
    const second = await context.waitForScreen({ title: 'Second' });

    await context.screen.startRecording();
    await record(400);
    await second.activate();
    await record(400);

    expect(await context.screen.stopRecording()).toHaveLength(1);
  });

  it(SHOWN ? 'records a window the app showed and then hid' : 'records a window the app never showed', async () => {
    const blinking = '<body style="margin:0;background:rgb(255,0,0)"><script>let blue = false; setInterval(() => { blue = !blue; document.body.style.background = blue ? "rgb(0,0,255)" : "rgb(255,0,0)"; }, 100)</script>';
    await using context = await launchApp(`app.whenReady().then(async () => {
  const window = new BrowserWindow({ show: ${SHOWN}, width: 300, height: 200 });
  await window.loadURL(${JSON.stringify(dataUrl(blinking))});
  setTimeout(() => window.hide(), ${SHOWN_MS});
});`);
    await context.app.open();

    await expect.poll(() => context.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((window) => window.isVisible())), { timeout: 10_000 }).toEqual([false]);

    await context.screen.startRecording();
    await record(1500);
    const frames = frameColours(fileOf(await context.screen.stopRecording()));

    expect(frames.some(([red, , blue]) => red > 180 && blue < 80)).toBe(true);
    expect(frames.some(([red, , blue]) => red < 80 && blue > 180)).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('fails a recording, and keeps no file, when the encoder fails before writing video', async () => {
    const failing = encoder('cat > /dev/null\nexit 23');
    vi.stubEnv('E2E_FFMPEG_PATH', failing.script);

    await using context = await launchApp(TWO_WINDOWS);
    await context.app.open();

    await context.screen.startRecording();
    await record(300);

    await expect(context.screen.stopRecording()).rejects.toThrow(/exited with 23/);
    expect(existsSync(recordedOutput(failing.pathFile))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('fails a recording within seconds when the encoder stops reading its frames', async () => {
    const noise = '<body style="margin:0"><canvas width="600" height="400"></canvas><script>const c = document.querySelector("canvas").getContext("2d"); const image = c.createImageData(600, 400); setInterval(() => { for (let i = 0; i < image.data.length; i += 1) image.data[i] = Math.random() * 256; c.putImageData(image, 0, 0); }, 30)</script>';
    const stuck = encoder('exec sleep 60');
    vi.stubEnv('E2E_FFMPEG_PATH', stuck.script);

    await using context = await launchApp(`app.whenReady().then(() => new BrowserWindow({ show: ${SHOWN}, width: 600, height: 400 }).loadURL(${JSON.stringify(dataUrl(noise))}));`);
    await context.app.open();

    await context.screen.startRecording();
    await record(2000);
    const started = Date.now();

    await expect(context.screen.stopRecording()).rejects.toThrow(/could not be finalized: ffmpeg was killed/);
    expect(Date.now() - started).toBeLessThan(14_000);
    expect(existsSync(recordedOutput(stuck.pathFile))).toBe(false);
  });

  it('ends a recording with no video when the window\'s page never yields', async () => {
    await using context = await launchApp(TWO_WINDOWS);
    await context.app.open();

    void context.screen.evaluate(() => {
      console.log('busy');

      while (true) {
      }
    }).catch(() => undefined);
    await expect.poll(async () => (await context.app.logs.snapshot()).map((entry) => entry.text)).toContain('busy');

    await context.screen.startRecording();
    await record(300);
    const started = Date.now();

    await expect(context.screen.stopRecording()).rejects.toThrow(/nothing was shown while recording/);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('stops a recording within seconds, and keeps its video, while the main process is busy', async () => {
    const output = tempFolder();
    const marker = path.join(output, 'busy');
    await using context = await launchApp(`${TWO_WINDOWS}
app.on('block', (marker) => {
  const fs = require('node:fs');
  fs.writeFileSync(marker, 'busy');
  const end = Date.now() + 15_000;
  while (Date.now() < end);
  fs.writeFileSync(marker, 'done');
});`);
    await context.app.open();

    await context.screen.evaluate(() => {
      document.documentElement.animate({ backgroundColor: ['red', 'blue'] }, { duration: 500, iterations: Infinity });
    });

    vi.stubEnv(process.platform === 'win32' ? 'TEMP' : 'TMPDIR', output);
    await context.screen.startRecording();
    await expect.poll(() => globSync('**/*.webm', { cwd: output }), { timeout: 10_000 }).toHaveLength(1);
    vi.unstubAllEnvs();

    void context.app.evaluate(({ app }, file) => {
      app.emit('block', file);
    }, marker).catch(() => undefined);
    await expect.poll(() => existsSync(marker)).toBe(true);
    const started = Date.now();

    const file = fileOf(await context.screen.stopRecording());
    expect(Date.now() - started).toBeLessThan(8000);
    expect(readFileSync(marker, 'utf8')).toBe('busy');
    expect(file).toMatch(/\.webm$/);
    expect(frameColours(file).length).toBeGreaterThan(0);
  });
});
