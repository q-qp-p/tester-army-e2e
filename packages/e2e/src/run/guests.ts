import { mkdir, readdir, rename, rm, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { markAbandonedRejection } from '@e2e-dev/core/lib/internal/abandoned';
import { classifyError, classifyErrors, InfrastructureError, TestError, withHint, type E2EError } from '@e2e-dev/core/lib/internal/errors';
import { keeps, type Keep } from './recording-modes.ts';
import { withTimeout } from '@e2e-dev/core/lib/internal/time';
import type { SessionOutputOptions } from '@e2e-dev/core/lib/run/automation-session';
import { artifactFile } from '@e2e-dev/core/lib/run/artifacts';
import { writeAppLogFile, type AttemptArtifacts, type ContextArtifacts } from './artifacts.ts';
import type { TestArtifacts } from './screenshots.ts';
import type { AttemptRecord } from './records.ts';
import type { AppLogStore } from '@e2e-dev/core/lib/run/log-stream';
import type { StepRecorder, StepRecorderOptions } from '@e2e-dev/core/lib/run/steps';

const VIDEO_DIR = 'video';
const CONTEXT_DIR = 'contexts';

export interface GuestName {
  readonly name: string;
  readonly key: string;
  readonly screenshots?: TestArtifacts['screenshots'];
}

interface GuestSession {
  settle?(): Promise<void>;
  busy(): boolean;
  abandonRunning(): Error | undefined;
  close(): Promise<void>;
}

type HeldVideo = { readonly actor: string } & (
  | { readonly file: string; readonly key: string; readonly startedAt: string | undefined }
  | { readonly url: string; readonly mediaType: string; readonly startedAt: string }
);

interface Opening {
  readonly onTimeout: (() => void) | undefined;
  work?: Promise<void>;
}

interface Held {
  readonly opened: GuestSession;
  closing?: Promise<void>;
}

export interface AttemptGuestOptions {
  readonly keep: Keep | undefined;
  readonly trace: Keep | undefined;
  readonly filePrefix: string;
  readonly cleanupTimeout: number;
}

export class AttemptGuestSessions {
  private readonly sessions: Held[] = [];
  private readonly recorders: { readonly recorder: StepRecorder; readonly name: GuestName }[] = [];
  private readonly opening = new Map<AbortController, Opening>();
  private readonly videos: HeldVideo[] = [];
  private readonly dirs: string[] = [];
  private readonly failures: E2EError[] = [];
  private closing: Promise<void> | undefined;
  private filing = true;

  constructor(private readonly steps: StepRecorder, private readonly artifacts: AttemptArtifacts, private readonly options: AttemptGuestOptions) {}

  async settlePhase(primary: Promise<void>): Promise<E2EError[]> {
    const results = await Promise.allSettled([primary, ...this.sessions.map(({ opened }) => opened.settle?.())]);
    return results.flatMap((result) => result.status === 'rejected' ? [classifyError(result.reason)] : []);
  }

  get recordsVideo(): boolean {
    return this.options.keep !== undefined;
  }

  async abandonRunning(): Promise<E2EError[]> {
    const errors: E2EError[] = this.sessions.flatMap(({ opened }) => {
      const error = opened.abandonRunning();
      return error === undefined ? [] : [classifyError(error)];
    });
    for (let i = 0; i < this.opening.size; i++) {
      errors.push(new TestError('STEP_NOT_AWAITED', withHint('the test body returned before launch() finished', 'put `await` in front of it')));
    }
    await this.quiesce();
    return errors;
  }

  async quiesce(): Promise<void> {
    this.cancelOpenings();
    await Promise.all(this.sessions.filter(({ opened }) => opened.busy()).map((session) => this.close(session)));
  }

  appLogStores(): readonly AppLogStore[] {
    return this.recorders.map(({ recorder }) => recorder.appLogs);
  }

  closeAll(): Promise<void> {
    return this.closing ??= this.drain();
  }

  private async drain(): Promise<void> {
    this.cancelOpenings();
    await Promise.all([
      ...this.sessions.map((session) => this.close(session)),
      ...Array.from(this.opening, ([controller, opening]) => this.waitOut(controller, opening)),
    ]);
  }

  async settle(status: AttemptRecord['status']): Promise<readonly E2EError[]> {
    await this.closeAll();
    this.filing = false;
    for (const { recorder } of this.recorders) recorder.cutOff();
    const { sink } = this.artifacts;
    const kept = this.options.keep !== undefined && keeps(this.options.keep, status);
    const parts = new Map<string, number>();
    for (const video of this.videos.splice(0)) {
      if ('url' in video) {
        if (kept) sink.link(video.url, { mediaType: video.mediaType, startedAt: video.startedAt, actor: video.actor });
        continue;
      }
      if (!kept) {
        await rm(video.file, { force: true });
        continue;
      }
      const part = (parts.get(video.key) ?? 0) + 1;
      parts.set(video.key, part);
      const stem = /^\d{3,}$/.test(video.key) ? `~${video.key}` : video.key;
      const file = path.posix.join(VIDEO_DIR, `${this.options.filePrefix}${stem}${part === 1 ? '' : `~part${part}`}${path.extname(video.file)}`);
      try {
        await mkdir(path.join(sink.dir, VIDEO_DIR), { recursive: true });
        await rename(video.file, path.join(sink.dir, file));
        sink.register('video', file, { actor: video.actor, ...(video.startedAt === undefined ? {} : { startedAt: video.startedAt }) });
      } catch (cause) {
        this.failures.push(classifyError(cause));
      }
    }
    if (this.options.trace !== undefined && keeps(this.options.trace, status)) {
      for (const { recorder, name } of this.recorders) {
        try {
          await writeAppLogFile(sink, `${this.options.filePrefix}${name.key}`, recorder.appLogs.lines(), { actor: name.name });
        } catch (cause) {
          this.failures.push(classifyError(cause));
        }
      }
    }
    const dirs = this.dirs.splice(0);
    for (const dir of dirs) await removeEmpty(dir);
    if (dirs.length > 0) await rmdir(path.join(sink.dir, CONTEXT_DIR)).catch(() => undefined);
    return this.failures;
  }

  private releases: (() => void)[] | undefined = [];

  readonly holdSecrets = (release: () => void): void => {
    if (this.releases) this.releases.push(release);
    else release();
  };

  [Symbol.dispose](): void {
    const releases = this.releases;
    this.releases = undefined;
    for (const release of releases ?? []) release();
  }

  private cancelOpenings(): void {
    for (const opening of this.opening.keys()) opening.abort();
  }

  session(made: GuestName, onTimeout?: () => void) {
    const opening = new AbortController();
    const pending: Opening = { onTimeout };
    if (this.closing) opening.abort();
    else this.opening.set(opening, pending);
    const report = {
      steps: (own: Pick<StepRecorderOptions, 'redact' | 'redactCut' | 'signal'>) => {
        const recorder = this.steps.forContext(made.name, own);
        this.recorders.push({ recorder, name: made });
        return recorder;
      },
      output: ({ steps, ledger }: SessionOutputOptions) => ({
        sink: this.artifactsOf(made, { currentStepId: () => steps.currentStepId, ledger }),
      }),
    };
    return {
      signal: opening.signal,
      report,
      pending: () => this.opening.has(opening),
      take: (opened: GuestSession) => {
        if (this.closing || opening.signal.aborted) return false;
        this.opening.delete(opening);
        this.sessions.push({ opened });
        return true;
      },
      failed: (error: unknown) => {
        this.opening.delete(opening);
        if (opening.signal.aborted) markAbandonedRejection(error);
      },
      wait: (work: Promise<unknown>) => {
        pending.work = work.then(() => undefined, () => undefined);
        void pending.work.then(() => this.opening.delete(opening));
      },
    };
  }

  private async waitOut(controller: AbortController, { work, onTimeout }: Opening): Promise<void> {
    if (!work) return;
    try {
      await withTimeout(work, this.options.cleanupTimeout, () => new InfrastructureError('CLEANUP_TIMEOUT', 'launch() was cancelled when the test ended, and did not finish closing what it had opened'));
    } catch (cause) {
      this.opening.delete(controller);
      onTimeout?.();
      this.failures.push(classifyError(cause));
    }
  }

  private artifactsOf({ name: actor, key, screenshots }: GuestName, own: Pick<ContextArtifacts, 'currentStepId' | 'ledger'>): TestArtifacts {
    const filed = this.artifacts.forContext({ actor, segments: [CONTEXT_DIR, `${this.options.filePrefix}${key}`], ...own });
    this.dirs.push(filed.dir);
    const refuseLate = (): void => {
      if (!this.filing) throw new InfrastructureError('CANCELLED', `the test that made context "${actor}" has ended`);
    };
    return {
      ...filed,
      ...(screenshots && { screenshots: { ...screenshots, context: key } }),
      register: (kind, relativePath, registration) => {
        refuseLate();
        if (kind !== 'video' || registration?.recording === true) return filed.register(kind, relativePath, registration);
        this.videos.push({ actor, key, file: artifactFile(filed.dir, relativePath), startedAt: registration?.startedAt });
        return '';
      },
      link: (url, link) => {
        refuseLate();
        if (link.recording === true) return filed.link(url, link);
        this.videos.push({ actor, url, mediaType: link.mediaType, startedAt: link.startedAt });
        return '';
      },
    };
  }

  private close(held: Held): Promise<void> {
    held.closing ??= held.opened.close().catch((cause: unknown) => {
      this.failures.push(...classifyErrors(cause));
    });
    return held.closing;
  }
}

async function removeEmpty(dir: string): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (entry.isDirectory()) await removeEmpty(path.join(dir, entry.name));
  }
  await rmdir(dir).catch(() => undefined);
}
