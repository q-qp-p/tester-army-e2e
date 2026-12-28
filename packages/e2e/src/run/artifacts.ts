import { createHash } from 'node:crypto';
import { createReadStream, mkdirSync, readFileSync } from 'node:fs';
import { mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { writeBlob } from '@e2e-dev/core/lib/internal/blob';
import type { SecretLedger } from '@e2e-dev/core/lib/internal/redact';
import { withAbort } from '@e2e-dev/core/lib/internal/time';
import { artifactFile, mediaTypeFor, scanDownload } from '@e2e-dev/core/lib/run/artifacts';
import type { ArtifactRegistration, ArtifactSink } from '@e2e-dev/core/lib/run/client';
import type { AppLogLine } from '@e2e-dev/core/lib/run/log-stream';
import type { ArtifactStore, ArtifactStoreCallOptions, StoredArtifact } from '../types/artifacts.ts';
import type { ArtifactRecord } from './records.ts';

const REDACTION_BY_KIND: Readonly<Record<ArtifactRecord['kind'], ArtifactRecord['redaction']>> = {
  screenshot: 'incomplete',
  video: 'incomplete',
  download: 'incomplete',
  log: 'complete',
};

export interface AttemptArtifacts {
  readonly dir: string;
  readonly records: ArtifactRecord[];
  readonly sink: ArtifactSink;
  settle(): Promise<void>;
  forContext(context: ContextArtifacts): ArtifactSink;
}

export interface ContextArtifacts {
  readonly actor: string;
  readonly segments: readonly string[];
  readonly currentStepId: () => string | undefined;
  readonly ledger: () => SecretLedger | undefined;
}

export function createAttemptArtifacts(options: {
  artifactsRoot: string;
  segments: readonly string[];
  attemptId: string;
  currentStepId?: () => string | undefined;
  store?: ArtifactStore;
  ledger?: () => SecretLedger | undefined;
  identity?: { readonly runId: string; readonly testId: string; readonly attemptId?: string };
  storeTimeoutMs?: number;
}): AttemptArtifacts {
  const storeTimeoutMs = options.storeTimeoutMs ?? STORE_CALL_TIMEOUT_MS;
  const records: ArtifactRecord[] = [];
  const pending: Promise<void>[] = [];
  const downloads = new AbortController();

  const settle = async (): Promise<void> => {
    downloads.abort();
    while (pending.length > 0) await Promise.all(pending.splice(0));
  };

  const filing = (context?: ContextArtifacts): ArtifactSink => {
    const segments = [...options.segments, ...(context?.segments ?? [])];
    const dir = path.join(options.artifactsRoot, ...segments);
    mkdirSync(dir, { recursive: true });
    const currentStepId = context === undefined ? options.currentStepId : context.currentStepId;
    return {
      dir,
      downloadSignal: downloads.signal,
      register: (kind, relativePath, registration?: ArtifactRegistration) => {
        const absolute = artifactFile(dir, relativePath);
        const canonical = path.relative(dir, absolute).split(path.sep).join('/');
        const id = `${options.attemptId}:artifact:${records.length}`;
        const actor = registration?.actor ?? context?.actor;
        const stepId = registration?.stepId ?? (registration?.actor === undefined ? currentStepId?.() : undefined);
        const startedAt = registration?.startedAt;
        const record: ArtifactRecord = {
          id,
          kind,
          mediaType: mediaTypeFor(relativePath),
          ...(startedAt === undefined ? {} : { startedAt }),
          ...(actor === undefined ? {} : { actor }),
          redaction: 'incomplete',
          producer: stepId === undefined ? { kind: 'attempt' } : { kind: 'step', stepId },
        };
        records.push(record);
        if (registration?.missing === true) return id;
        const reportPath = path.posix.join(...segments, canonical);
        const ledger = kind === 'download' ? (context === undefined ? options.ledger : context.ledger)?.() : undefined;
        pending.push(
          (async () => {
            const scan = registration?.redaction === undefined && ledger ? scanDownload(absolute, ledger) : undefined;
            const redaction = scan ? await scan : registration?.redaction ?? REDACTION_BY_KIND[kind];
            const measured = await measure(absolute);
            if (measured === undefined) return;
            record.path = reportPath;
            record.size = measured.size;
            record.sha256 = measured.sha256;
            record.redaction = redaction;
            const { store } = options;
            if (store === undefined) return;
            let bytes: Uint8Array | undefined;
            const artifact: StoredArtifact = {
              kind,
              mediaType: record.mediaType,
              file: absolute,
              get bytes() {
                return (bytes ??= readFileSync(absolute));
              },
              size: record.size,
              sha256: record.sha256,
              path: reportPath,
              redaction: record.redaction,
              runId: options.identity?.runId ?? '',
              testId: options.identity?.testId ?? '',
              attemptId: options.identity?.attemptId ?? options.attemptId,
              ...(stepId === undefined ? {} : { stepId }),
              ...(startedAt === undefined ? {} : { startedAt }),
            };
            const ref = await storeRef(storeTimeoutMs, (call) => store.put(artifact, call));
            if (ref !== undefined) record.ref = ref;
          })(),
        );
        return id;
      },
      link: (url, link) => {
        const id = `${options.attemptId}:artifact:${records.length}`;
        const actor = link.actor ?? context?.actor;
        const stepId = link.stepId ?? (link.actor === undefined ? currentStepId?.() : undefined);
        const record: ArtifactRecord = {
          id,
          kind: 'video',
          mediaType: link.mediaType,
          url,
          startedAt: link.startedAt,
          ...(actor === undefined ? {} : { actor }),
          redaction: REDACTION_BY_KIND.video,
          producer: stepId === undefined ? { kind: 'attempt' } : { kind: 'step', stepId },
        };
        records.push(record);
        const { store } = options;
        const putLink = store?.putLink?.bind(store);
        if (putLink !== undefined) {
          pending.push(
            (async () => {
              const ref = await storeRef(storeTimeoutMs, (call) => putLink({
                kind: 'video',
                url,
                mediaType: link.mediaType,
                redaction: 'incomplete',
                runId: options.identity?.runId ?? '',
                testId: options.identity?.testId ?? '',
                attemptId: options.identity?.attemptId ?? options.attemptId,
                startedAt: link.startedAt,
                ...(stepId === undefined ? {} : { stepId }),
              }, call));
              if (ref !== undefined) record.ref = ref;
            })(),
          );
        }
        return id;
      },
    };
  };

  const sink = filing();
  return { dir: sink.dir, records, sink, settle, forContext: filing };
}

export async function writeAppLogFile(sink: ArtifactSink, name: string, lines: readonly AppLogLine[], registration?: ArtifactRegistration): Promise<void> {
  if (lines.length === 0) {
    return;
  }

  await mkdir(path.join(sink.dir, 'logs'), { recursive: true });
  for (let copy = 1; ; copy += 1) {
    const relative = path.posix.join('logs', `${name}${copy === 1 ? '' : `~copy${copy}`}.jsonl`);
    try {
      await writeBlob(path.join(sink.dir, relative), jsonLines(lines), { exclusive: true });
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'EEXIST') {
        continue;
      }

      throw cause;
    }

    sink.register('log', relative, registration);
    return;
  }
}

function* jsonLines(lines: readonly AppLogLine[]): Generator<Uint8Array> {
  const encoder = new TextEncoder();
  for (const line of lines) {
    yield encoder.encode(`${JSON.stringify(line)}\n`);
  }
}

const STORE_CALL_TIMEOUT_MS = 5 * 60_000;

async function storeRef(timeoutMs: number, call: (options: ArtifactStoreCallOptions) => Promise<{ readonly ref: string }>): Promise<string | undefined> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), timeoutMs);
  try {
    const { ref } = await withAbort(() => call({ signal: deadline.signal }), deadline.signal, () => new Error('artifact store call timed out'));
    return typeof ref === 'string' && ref !== '' ? ref : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

async function measure(absolute: string): Promise<{ size: number; sha256: string } | undefined> {
  try {
    const { size } = await stat(absolute);
    const hash = createHash('sha256');
    await pipeline(createReadStream(absolute), hash);
    return { size, sha256: hash.digest('hex') };
  } catch {
    return undefined;
  }
}
