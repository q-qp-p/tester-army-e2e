import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, openAsBlob, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { raceAbort, type VideoSegment } from '@e2e-dev/core/engine';
import { cancelled, driverFailure } from './errors.ts';
import { invalidState, type Operation } from './support.ts';

interface ScreenRecorder {
  start(file: string, operation: Operation): Promise<unknown>;
  stop(operation: Operation): Promise<unknown>;
}

interface Recording {
  readonly file: string;
  readonly videos: AttemptVideos;
  startedAt: string;
  finished?: true;
  stopping?: Promise<void> | undefined;
}

export class AttemptVideos {
  private directory: string | undefined;
  private discarded = false;
  private readonly recordings: Recording[] = [];

  file(name: string): string {
    this.directory ??= mkdtempSync(path.join(tmpdir(), 'e2e-mobile-video-'));
    return path.join(this.directory, name);
  }

  add(recording: Recording): void {
    this.recordings.push(recording);
  }

  finish(recording: Recording): void {
    recording.finished = true;
    this.removeIfIdle();
  }

  async discard(): Promise<void> {
    await Promise.allSettled(this.recordings.flatMap(({ stopping }) => (stopping === undefined ? [] : [stopping])));
    this.discardWhenIdle();
  }

  discardWhenIdle(): void {
    this.discarded = true;
    this.removeIfIdle();
  }

  private removeIfIdle(): void {
    if (!this.discarded || this.directory === undefined || this.recordings.some(({ finished }) => !finished)) return;
    try {
      rmSync(this.directory, { recursive: true, force: true });
      this.directory = undefined;
    } catch {
    }
  }
}

export class VideoRecorder {
  private recording: Recording | undefined;

  constructor(private readonly screen: ScreenRecorder) {}

  async start(videos: AttemptVideos, operation: Operation): Promise<void> {
    if (operation.signal.aborted) throw cancelled('start video recording cancelled');
    if (this.recording !== undefined) throw invalidState('a video is already recording');
    const recording: Recording = { file: videos.file(`video-${randomUUID().slice(0, 8)}.mp4`), videos, startedAt: new Date().toISOString() };
    this.recording = recording;
    videos.add(recording);
    try {
      await this.screen.start(recording.file, operation);
      recording.startedAt = new Date().toISOString();
    } catch (cause) {
      if (driverFailure(cause)?.delivered === false && !operation.signal.aborted) {
        this.finished(recording);
      }
      throw cause;
    }
  }

  async stop(operation: Operation): Promise<readonly VideoSegment[]> {
    const video = this.recording;
    if (video === undefined) return [];
    await this.stopScreen(video, operation);
    if (!existsSync(video.file)) return [];
    return [{ data: await openAsBlob(video.file, { type: 'video/mp4' }), startedAt: video.startedAt }];
  }

  get active(): boolean {
    return this.recording !== undefined;
  }

  async settle(operation: Operation): Promise<boolean> {
    const video = this.recording;
    if (video === undefined) return true;
    return this.stopScreen(video, operation).then(() => true, () => false);
  }

  forget(): void {
    const video = this.recording;
    if (video === undefined) return;
    this.finished(video);
    video.videos.discardWhenIdle();
  }

  private finished(recording: Recording): void {
    if (this.recording === recording) this.recording = undefined;
    recording.videos.finish(recording);
  }

  private stopScreen(video: Recording, { signal, timeoutMs }: Operation): Promise<void> {
    return raceAbort(() => {
      video.stopping ??= this.screen.stop({ signal: new AbortController().signal, timeoutMs }).then(
        () => this.finished(video),
        (cause: unknown) => {
          video.stopping = undefined;
          if (driverFailure(cause)?.delivered === true) this.finished(video);
          throw cause;
        },
      );
      return video.stopping;
    }, signal, 'stop video recording');
  }
}
