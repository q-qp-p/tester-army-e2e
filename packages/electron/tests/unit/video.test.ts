import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PageTarget } from '../../src/page.ts';
import { Recorder } from '../../src/video.ts';

interface Held {
  readonly answer: () => void;
}

function pageReply(method: string): object {
  if (method === 'Runtime.evaluate') return { result: { value: [100, 100] } };
  if (method === 'Page.captureScreenshot') return { data: 'AAAA' };
  return {};
}

class FakePage {
  recording = false;

  setRecording(active: boolean): void {
    this.recording = active;
  }

  readonly generation = 0;
  readonly sent: string[] = [];
  listeners = 0;
  private readonly holds = new Map<string, Held[]>();

  readonly session = {
    send: (method: string): Promise<unknown> => {
      this.sent.push(method);
      const answer = pageReply(method);
      const held = this.holds.get(method)?.shift();
      if (held === undefined) return Promise.resolve(answer);
      return new Promise((resolve) => {
        (held as { answer: () => void }).answer = () => resolve(answer);
      });
    },
    on: (): (() => void) => {
      this.listeners += 1;
      let on = true;
      return () => {
        if (on) this.listeners -= 1;
        on = false;
      };
    },
  };

  hold(method: string): Held {
    const held: { answer: () => void } = { answer: () => undefined };
    this.holds.set(method, [...(this.holds.get(method) ?? []), held]);
    return { answer: () => held.answer() };
  }

  isClosed(): boolean {
    return false;
  }

  asTarget(): PageTarget {
    return this as unknown as PageTarget;
  }
}

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(process.platform === 'win32')('Recorder', () => {
  it('starts no screencast for a window switch that the end of the recording left waiting', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'e2e-electron-video-'));
    directories.push(directory);
    const encoder = path.join(directory, 'ffmpeg.sh');
    writeFileSync(encoder, '#!/bin/sh\ncat > /dev/null\n', { mode: 0o755 });
    const one = new FakePage();
    const two = new FakePage();
    const startOne = one.hold('Page.startScreencast');
    const recorder = new Recorder(encoder, directory, 'video.webm');
    recorder.follow(one.asTarget());
    recorder.follow(two.asTarget());
    const stopping = recorder.stop();
    const stopOne = one.hold('Page.stopScreencast');
    await wait(1000);
    startOne.answer();
    await stopping;
    stopOne.answer();
    await wait(100);
    expect(two.sent).not.toContain('Page.startScreencast');
    expect(two.recording).toBe(false);
    expect(two.listeners).toBe(0);
  });

  it('goes on to the next window when a window never answers with its size', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'e2e-electron-video-'));
    directories.push(directory);
    const encoder = path.join(directory, 'ffmpeg.sh');
    writeFileSync(encoder, '#!/bin/sh\ncat > /dev/null\n', { mode: 0o755 });
    const one = new FakePage();
    const busy = new FakePage();
    busy.hold('Runtime.evaluate');
    const recorder = new Recorder(encoder, directory, 'video.webm');
    try {
      recorder.follow(one.asTarget());
      recorder.follow(busy.asTarget());
      recorder.follow(one.asTarget());
      await vi.waitFor(() => expect(one.sent.filter((method) => method === 'Page.startScreencast')).toHaveLength(2), { timeout: 10_000 });
    } finally {
      await recorder.abandon();
    }
  });

  it('kills an encoder that is still closing when the recording runs out of close time', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'e2e-electron-video-'));
    directories.push(directory);
    const encoder = path.join(directory, 'ffmpeg.sh');
    writeFileSync(encoder, '#!/bin/sh\nexec sleep 60\n', { mode: 0o755 });
    const page = new FakePage();
    const sent = async (method: string): Promise<void> => {
      while (!page.sent.includes(method)) await new Promise((resolve) => setImmediate(resolve));
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const recorder = new Recorder(encoder, directory, 'video.webm');
    try {
      recorder.follow(page.asTarget());
      await sent('Page.captureScreenshot');
      page.hold('Page.stopScreencast');
      const stopping = recorder.stop();
      stopping.catch(() => undefined);
      await sent('Page.stopScreencast');
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.advanceTimersByTimeAsync(8_000);
      await expect(stopping).rejects.toThrow(/ffmpeg was killed/);
    } finally {
      vi.useRealTimers();
      await recorder.abandon();
    }
  });

  it('encodes the repeats of a still window as it stays still, not all at once when the recording stops', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'e2e-electron-video-'));
    directories.push(directory);
    const encoder = path.join(directory, 'ffmpeg.sh');
    writeFileSync(encoder, '#!/bin/sh\nfor output; do :; done\ncat > "$output"\n', { mode: 0o755 });
    const output = path.join(directory, 'video.webm');
    const frames = (): number => (statSync(output, { throwIfNoEntry: false })?.size ?? 0) / 3;
    const until = async (count: number): Promise<void> => {
      const deadline = Date.now() + 5_000;
      while (frames() < count) {
        if (Date.now() > deadline) throw new Error(`the encoder took ${String(frames())} frames, expected ${String(count)}`);
        await wait(20);
      }
    };
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
    const recorder = new Recorder(encoder, directory, 'video.webm');
    try {
      recorder.follow(new FakePage().asTarget());
      await until(1);
      vi.advanceTimersByTime(1_000);
      await until(25);
      expect(frames()).toBe(25);
      expect(await recorder.stop()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      await recorder.abandon();
    }
  });
});
