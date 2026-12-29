import { lstatSync, mkdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import { hostedVideoUrl } from '../internal/urls.ts';
import { diagnosticCall, EngineError, type EngineCall, type SessionVideoSegment, type TargetSession } from '../engine/surface.ts';
import { ConfigurationError, TestError } from '../internal/errors.ts';
import { realmSlot } from '../internal/realm-slot.ts';
import type { RecordedVideo } from '../types.ts';
import { artifactFile } from './artifacts.ts';
import type { ArtifactSink } from './client.ts';
import { processHasSeenAppSecret } from './secrecy.ts';

interface RecordingFacts {
  readonly file: string;
  readonly stamp: string;
  readonly capturedMs: number;
}

const recordingsSlot = realmSlot<WeakMap<readonly RecordedVideo[], RecordingFacts>>('e2e.recordingFacts.v1');

function recordingFacts(): WeakMap<readonly RecordedVideo[], RecordingFacts> {
  let facts = recordingsSlot.get(globalThis);
  if (facts === undefined) {
    facts = new WeakMap();
    recordingsSlot.set(globalThis, facts);
  }
  return facts;
}

function recordingStamp(file: string): string | undefined {
  try {
    const stat = lstatSync(file, { bigint: true });
    return stat.isFile() ? [stat.dev, stat.ino, stat.size, stat.ctimeNs].join('/') : undefined;
  } catch {
    return undefined;
  }
}

export function recordedVideoInfo(videos: readonly RecordedVideo[]) {
  const saved = recordingFacts().get(videos);
  if (saved === undefined || videos.length !== 1) return undefined;
  const [video] = videos;
  if (video === undefined || !('path' in video) || video.path !== saved.file) return undefined;
  if (recordingStamp(saved.file) !== saved.stamp) return undefined;
  return { file: saved.file, capturedMs: saved.capturedMs, hasAppSecrets: processHasSeenAppSecret() };
}

interface Span {
  readonly index: number;
  readonly stem: string;
  readonly pageEnds: Set<{ readonly at: number }>;
}

class SessionRecordings {
  private holder: 'attempt' | 'stopping' | Span | undefined;
  private spans = 0;

  constructor(
    private readonly session: TargetSession,
    private readonly targetName: string,
  ) {}

  get spanRunning(): boolean {
    return typeof this.holder === 'object';
  }

  pageEnding(): (() => void) | undefined {
    const span = this.holder;
    if (typeof span !== 'object') return undefined;
    const end = { at: Date.now() };
    span.pageEnds.add(end);
    return () => { span.pageEnds.delete(end); };
  }

  async startAttemptVideo(operation: EngineCall): Promise<void> {
    this.holder = 'attempt';
    await this.session.artifacts.startVideo!(diagnosticCall(operation));
  }

  async stopAttemptVideo(operation: EngineCall, options?: { readonly discard?: boolean }): Promise<readonly SessionVideoSegment[]> {
    if (this.holder === 'attempt') this.holder = undefined;
    return this.session.artifacts.stopVideo!(operation, options);
  }

  async startSpan(name: string | undefined, operation: EngineCall): Promise<void> {
    const { startVideo, stopVideo } = this.session.artifacts;
    if (startVideo === undefined || stopVideo === undefined) {
      throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `screen.startRecording(): target "${this.targetName}" has an engine that records no video`);
    }
    if (this.holder === 'attempt') {
      throw new ConfigurationError(
        'UNSUPPORTED_CAPABILITY',
        `screen.startRecording() cannot record while the test's video records, since the engine has one recorder; set video: 'off' on the test: test('...', { video: 'off' }, ...)`,
      );
    }
    if (this.holder !== undefined) {
      throw new TestError('INVALID_ARGUMENT', 'screen.startRecording(): a recording is already running; await screen.stopRecording() before starting another');
    }
    const index = this.spans + 1;
    const span: Span = { index, stem: `${String(index).padStart(3, '0')}-${fileStem(name)}`, pageEnds: new Set() };
    this.holder = span;
    try {
      await startVideo(operation);
    } catch (cause) {
      this.holder = undefined;
      await stopVideo(operation).catch(() => undefined);
      throw cause;
    }
    this.spans = index;
  }

  async stopSpan(operation: EngineCall, sink: ArtifactSink): Promise<{ readonly ids: readonly string[]; readonly videos: readonly [RecordedVideo, ...RecordedVideo[]] }> {
    const span = this.holder;
    if (typeof span !== 'object') {
      throw new TestError('INVALID_ARGUMENT', 'screen.stopRecording(): no recording is running; call screen.startRecording() first');
    }
    this.holder = 'stopping';
    const stopRequestedAt = Date.now();
    let segments: readonly SessionVideoSegment[];
    try {
      segments = await this.session.artifacts.stopVideo!(operation);
    } finally {
      if (this.holder === 'stopping') this.holder = undefined;
    }
    for (const segment of segments) if ('path' in segment) artifactFile(sink.dir, segment.path);
    const ids: string[] = [];
    const videos: RecordedVideo[] = [];
    for (const [position, segment] of segments.entries()) {
      if ('url' in segment) {
        const url = hostedVideoUrl(segment.url);
        if (url === undefined) {
          throw new EngineError('ENGINE_FAILURE', `the engine returned a video link that is not an http(s) URL: ${JSON.stringify(segment.url)}`, { retryable: false });
        }
        ids.push(sink.link(url, { mediaType: segment.mediaType, startedAt: segment.startedAt, recording: true }));
        videos.push({ url, mediaType: segment.mediaType, startedAt: segment.startedAt });
        continue;
      }
      const part = position === 0 ? '' : `-part${String(position + 1)}`;
      const relative = path.join('recordings', `${span.stem}${part}${path.extname(segment.path)}`);
      const absolute = path.join(sink.dir, relative);
      mkdirSync(path.dirname(absolute), { recursive: true });
      renameSync(path.join(sink.dir, segment.path), absolute);
      ids.push(sink.register('video', relative, { startedAt: segment.startedAt, recording: true }));
      videos.push({ path: absolute, startedAt: segment.startedAt });
    }
    const [first, ...rest] = videos;
    if (first === undefined) {
      throw new TestError('ACTION_FAILED', 'nothing was shown while recording');
    }
    const result: readonly [RecordedVideo, ...RecordedVideo[]] = [first, ...rest];
    this.rememberSpan(result, [...Array.from(span.pageEnds, ({ at }) => at), stopRequestedAt]);
    return { ids, videos: result };
  }

  private rememberSpan(videos: readonly [RecordedVideo, ...RecordedVideo[]], ends: readonly number[]): void {
    const [video, ...others] = videos;
    if (others.length > 0 || !('path' in video) || !/^https?:/.test(this.session.baseUrl?.href ?? '')) return;
    const stamp = recordingStamp(video.path);
    if (stamp === undefined) return;
    const startedAt = Date.parse(video.startedAt);
    const endedAt = ends.find((at) => at >= startedAt) ?? startedAt;
    recordingFacts().set(videos, { file: video.path, stamp, capturedMs: endedAt - startedAt });
  }
}

const recordingsBySession = new WeakMap<TargetSession, SessionRecordings>();

export function sessionRecordings(session: TargetSession, targetName: string): SessionRecordings {
  let recordings = recordingsBySession.get(session);
  if (recordings === undefined) {
    recordings = new SessionRecordings(session, targetName);
    recordingsBySession.set(session, recordings);
  }
  return recordings;
}

export function recordedPageEnding(session: TargetSession): (() => void) | undefined {
  return recordingsBySession.get(session)?.pageEnding();
}

function fileStem(name: string | undefined): string {
  if (name !== undefined && typeof name !== 'string') {
    throw new TestError('INVALID_ARGUMENT', 'screen.startRecording(): name must be a string');
  }
  return (name ?? 'recording').replaceAll(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) || 'recording';
}
