import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { EngineError } from '@e2e-dev/core/engine';
import { answerWithin } from './budget.ts';
import type { PageTarget } from './page.ts';

const FPS = 25;
const JPEG_QUALITY = 90;
const FRAME_GRACE_MS = 1_000;
const CLOSE_TIMEOUT_MS = 10_000;
const STDERR_TAIL = 2_000;
const LAST_SCREEN_MS = 2_000;
const SWITCH_WAIT_MS = 2_000;
const STOP_SCREENCAST_MS = 2_000;
const VIEWPORT_MS = 2_000;
const SPLIT_GROWTH = 1.25;

interface Size {
  readonly width: number;
  readonly height: number;
}

export interface RecordedVideo {
  readonly file: string;
  readonly startedAt: string;
}

interface Source {
  readonly page: PageTarget;
  stop(): Promise<void>;
}

interface Part {
  readonly encoder: FrameEncoder;
  readonly file: string;
  readonly relative: string;
  readonly startedAt: string;
}

export class Recorder {
  private part: Part | undefined;
  private readonly finished: { readonly encoder: FrameEncoder; readonly done: Promise<RecordedVideo | undefined> }[] = [];
  private source: Source | undefined;
  private switching: Promise<void> = Promise.resolve();
  private stopped = false;

  constructor(
    private readonly ffmpeg: string,
    private readonly directory: string,
    private readonly relative: string,
  ) {}

  follow(page: PageTarget | undefined): void {
    this.switching = this.switching.then(() => this.switchTo(page)).catch(() => undefined);
  }

  private async switchTo(page: PageTarget | undefined): Promise<void> {
    if (this.stopped || this.source?.page === page) return;
    await this.source?.stop();
    if (this.stopped) return;
    this.source = undefined;
    if (page === undefined || page.isClosed()) return;
    const { session } = page;
    const measuring = session.send('Runtime.evaluate', { expression: '[innerWidth, innerHeight]', returnByValue: true });
    const read = this.part === undefined ? await measuring : await answerWithin(measuring, VIEWPORT_MS);
    if (this.stopped) return;
    const [width, height] = Array.isArray(read?.result.value) ? read.result.value.map(Number) : [];
    const part = width === undefined || height === undefined ? this.part : this.fit({ width: Math.max(2, Math.floor(width / 2) * 2), height: Math.max(2, Math.floor(height / 2) * 2) });
    if (part === undefined) return;
    const { encoder } = part;
    const off = session.on('Page.screencastFrame', (frame) => {
      void encoder.frame(Buffer.from(frame.data, 'base64')).then(() => session.send('Page.screencastFrameAck', { sessionId: frame.sessionId })).catch(() => undefined);
    });
    page.setRecording(true);
    this.source = {
      page,
      stop: async () => {
        off();
        const stopped = session.send('Page.stopScreencast');
        page.setRecording(false);
        await answerWithin(stopped, STOP_SCREENCAST_MS);
      },
    };
    const source = this.source;
    try {
      await session.send('Page.startScreencast', { format: 'jpeg', quality: JPEG_QUALITY, maxWidth: encoder.size.width, maxHeight: encoder.size.height });
    } catch {
      off();
      page.setRecording(false);
      this.source = undefined;
      return;
    }
    if (this.stopped && this.source !== source) {
      await source.stop();
      return;
    }
    await this.snap();
  }

  async stop(): Promise<readonly RecordedVideo[]> {
    return await this.withinCloseTime(async () => {
      await this.settleSwitching();
      const { source, part } = this;
      try {
        await this.snap();
        await source?.stop();
      } finally {
        this.source = undefined;
        this.part = undefined;
        if (part !== undefined) this.retire(part);
      }
      const settled = await Promise.allSettled(this.finished.map(({ done }) => done));
      const failed = settled.find((result) => result.status === 'rejected');
      if (failed !== undefined) throw failed.reason;
      return settled.flatMap((result) => result.status === 'fulfilled' && result.value !== undefined ? [result.value] : []);
    });
  }

  private fit(size: Size): Part {
    const current = this.part;
    if (current !== undefined && size.width <= current.encoder.size.width * SPLIT_GROWTH && size.height <= current.encoder.size.height * SPLIT_GROWTH) return current;
    if (current !== undefined) this.retire(current);
    const count = this.finished.length;
    const relative = count === 0 ? this.relative : this.relative.replace(/\.webm$/, `-part${String(count + 1)}.webm`);
    const file = path.join(this.directory, relative);
    mkdirSync(path.dirname(file), { recursive: true });
    const width = Math.max(size.width, current?.encoder.size.width ?? 0);
    const height = Math.max(size.height, current?.encoder.size.height ?? 0);
    this.part = { encoder: new FrameEncoder(this.ffmpeg, { width, height }, file), file, relative, startedAt: new Date().toISOString() };
    return this.part;
  }

  private retire(part: Part): void {
    const done = finish(part);
    done.catch(() => undefined);
    this.finished.push({ encoder: part.encoder, done });
  }

  private async settleSwitching(): Promise<void> {
    await answerWithin(this.switching, SWITCH_WAIT_MS);
    this.stopped = true;
  }

  private async withinCloseTime<T>(end: () => Promise<T>): Promise<T> {
    const stuck = setTimeout(() => {
      this.part?.encoder.kill();
      for (const { encoder } of this.finished) encoder.kill();
    }, CLOSE_TIMEOUT_MS);
    try {
      return await end();
    } finally {
      clearTimeout(stuck);
    }
  }

  async snap(): Promise<void> {
    const { source, part } = this;
    if (source === undefined || part === undefined || source.page.isClosed()) return;
    const { generation } = source.page;
    const screen = await answerWithin(source.page.session.send('Page.captureScreenshot', { format: 'jpeg', quality: JPEG_QUALITY }), LAST_SCREEN_MS);
    if (screen === undefined || source.page.generation !== generation) return;
    await part.encoder.frame(Buffer.from(screen.data, 'base64'));
  }

  async abandon(): Promise<void> {
    await this.withinCloseTime(async () => {
      await this.settleSwitching();
      await this.source?.stop();
      this.source = undefined;
      await this.part?.encoder.abort();
      await Promise.allSettled(this.finished.map(({ done }) => done));
    });
  }
}

async function finish(part: Part): Promise<RecordedVideo | undefined> {
  const { encoder, file, relative, startedAt } = part;
  try {
    await encoder.close();
  } catch (cause) {
    if ((statSync(file, { throwIfNoEntry: false })?.size ?? 0) === 0) {
      rmSync(file, { force: true });
      throw new EngineError('ENGINE_FAILURE', `the video ${relative} could not be finalized: ${cause instanceof Error ? cause.message : String(cause)}`, { retryable: false, cause });
    }
  }
  return existsSync(file) ? { file, startedAt } : undefined;
}

class FrameEncoder {
  private readonly process: ChildProcess;
  private last: Buffer | undefined;
  private written = 0;
  private pending = 0;
  private readonly startedAt = performance.now();
  private writing: Promise<void> = Promise.resolve();
  private stderr = '';
  private failure: Error | undefined;
  private readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  private readonly ticker: ReturnType<typeof setInterval>;

  constructor(
    ffmpeg: string,
    readonly size: Size,
    private readonly output: string,
  ) {
    const { width, height } = size;
    const args = [
      '-loglevel', 'error',
      '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'mjpeg', '-i', 'pipe:0',
      '-y', '-an',
      '-c:v', 'libvpx-vp9', '-qmin', '0', '-qmax', '50', '-crf', '8', '-deadline', 'realtime', '-cpu-used', '8',
      '-b:v', '1M', '-row-mt', '1',
      '-vf', `scale=w='min(iw,${width})':h='min(ih,${height})':force_original_aspect_ratio=decrease,pad=${width}:${height}:0:0:gray,format=yuv420p`,
      output,
    ];
    this.process = spawn(ffmpeg, args, { stdio: ['pipe', 'ignore', 'pipe'] });
    this.process.stderr?.on('data', (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString()).slice(-STDERR_TAIL);
    });
    this.process.on('error', (cause) => {
      this.failure ??= cause;
    });
    this.process.stdin?.on('error', (cause) => {
      this.failure ??= cause;
    });
    this.exited = new Promise((resolve) => {
      this.process.once('error', () => resolve({ code: null, signal: null }));
      this.process.once('close', (code, signal) => resolve({ code, signal }));
    });
    this.ticker = setInterval(() => {
      if (this.pending === 0) this.fill(this.due(0));
    }, 1_000);
    this.ticker.unref();
    void this.exited.then(() => clearInterval(this.ticker));
  }

  frame(jpeg: Buffer): Promise<void> {
    const due = this.due(0);
    this.fill(due);
    if (this.written === due) this.write(jpeg);
    this.last = jpeg;
    return this.writing;
  }

  async close(): Promise<void> {
    clearInterval(this.ticker);
    if (this.last === undefined) {
      await this.abort();
      return;
    }
    const timer = setTimeout(() => this.process.kill('SIGKILL'), CLOSE_TIMEOUT_MS);
    this.fill(this.due(FRAME_GRACE_MS));
    await Promise.race([this.writing, this.exited]);
    this.process.stdin?.end();
    const { code, signal } = await this.exited.finally(() => clearTimeout(timer));
    if (this.failure !== undefined) throw new Error(`ffmpeg failed: ${this.failure.message}`);
    if (code !== 0) throw new Error(`ffmpeg ${signal === null ? `exited with ${String(code)}` : `was killed (${signal})`}${this.stderr === '' ? '' : `: ${this.stderr.trim()}`}`);
  }

  kill(): void {
    clearInterval(this.ticker);
    this.process.kill('SIGKILL');
    this.process.stdin?.destroy();
  }

  async abort(): Promise<void> {
    clearInterval(this.ticker);
    this.process.kill('SIGKILL');
    await this.exited;
    rmSync(this.output, { force: true });
  }

  private due(aheadMs: number): number {
    return Math.floor(((performance.now() + aheadMs - this.startedAt) / 1000) * FPS);
  }

  private fill(due: number): void {
    if (this.last === undefined) return;
    while (this.written < due) this.write(this.last);
  }

  private write(jpeg: Buffer): void {
    this.written += 1;
    this.pending += 1;
    this.writing = this.writing.then(() => this.push(jpeg)).finally(() => {
      this.pending -= 1;
    });
  }

  private push(jpeg: Buffer): Promise<void> | undefined {
    const stdin = this.process.stdin;
    if (stdin === null || !stdin.writable || this.failure !== undefined) return undefined;
    if (stdin.write(jpeg)) return undefined;
    return new Promise((resolve) => {
      const done = (): void => {
        stdin.off('drain', done);
        stdin.off('close', done);
        resolve();
      };
      stdin.once('drain', done);
      stdin.once('close', done);
    });
  }
}
