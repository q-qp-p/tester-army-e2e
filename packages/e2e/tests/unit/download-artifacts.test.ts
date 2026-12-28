import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SessionDownloadEvent, TargetSession } from '@e2e-dev/core/lib/engine/surface';
import { SecretLedger } from '@e2e-dev/core/lib/internal/redact';
import { createAttemptArtifacts } from '../../src/run/artifacts.ts';
import { routeDownloads } from '@e2e-dev/core/lib/run/downloads';
import type { ArtifactSink } from '@e2e-dev/core/lib/run/client';

type Sink = (download: SessionDownloadEvent) => Promise<void> | void | (() => Promise<void>);

const scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function directory(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'e2e-downloads-'));
  scratch.push(dir);
  return dir;
}

function sessionRoute() {
  let sink: Sink | undefined;
  const session = { downloads: { route: (next: Sink) => void (sink = next) } } as unknown as TargetSession;
  return {
    session,
    push: async (download: SessionDownloadEvent) => {
      const task = sink?.(download);
      await (typeof task === 'function' ? task() : task);
    },
  };
}

function routed(dir: string) {
  const { session, push } = sessionRoute();
  const registered: string[] = [];
  const artifacts: Pick<ArtifactSink, 'dir' | 'register'> = {
    dir,
    register: (_kind, relative) => {
      registered.push(relative);
      return `a${String(registered.length)}`;
    },
  };
  routeDownloads(session, artifacts as ArtifactSink, () => ({ stepId: undefined, attach: () => undefined }), () => undefined);
  return { push, registered };
}

const download = (text: string, suggestedFilename?: string): SessionDownloadEvent => ({ data: new Blob([text]), ...(suggestedFilename === undefined ? {} : { suggestedFilename }) });

describe('download artifacts', () => {
  it('numbers downloads past what the shared directory holds, so neither a later serial member nor one writing at once overwrites another', async () => {
    const shared = directory();
    const first = routed(shared);
    await first.push(download('first', 'a.csv'));
    await first.push(download('second', 'b.csv'));
    const second = routed(shared);
    await Promise.all([second.push(download('third', 'c.csv')), first.push(download('fourth', 'd.csv'))]);
    expect([...first.registered, ...second.registered].toSorted()).toEqual(['001.csv', '002.csv', '003.csv', '004.csv'].map((name) => path.join('downloads', name)));
    expect(readFileSync(path.join(shared, 'downloads', '001.csv'), 'utf8')).toBe('first');
    expect(readdirSync(path.join(shared, 'downloads')).map((name) => readFileSync(path.join(shared, 'downloads', name), 'utf8')).toSorted()).toEqual(['first', 'fourth', 'second', 'third']);
  });

  it('keeps only an allow-listed extension, so a page cannot put a secret into a report path', async () => {
    const suggested = ['report.CSV', 'invoice.pdf', 'token.sk_live_51Habc', 'dump.ghp1234567890abcd', '..', 'noextension', '.txt', '/tmp/dl/.json', '.sk_live_51Habc'];
    const { push, registered } = routed(directory());
    for (const name of suggested) await push(download('payload', name));
    await push(download('payload'));
    expect(registered.map((relative) => path.basename(relative))).toEqual(['001.csv', '002.pdf', '003', '004', '005', '006', '007.txt', '008.json', '009', '010']);
  });

  it('redacts known values in a text download before writing it, and keeps other bytes as served', async () => {
    const secret = 'download-secret-Qx7-2718';
    const ledger = new SecretLedger([['api-key', secret]]);
    const artifacts = createAttemptArtifacts({ artifactsRoot: directory(), segments: ['web', 'test-1', 'attempt-0'], attemptId: 'attempt-1' });
    const { session, push } = sessionRoute();
    routeDownloads(session, artifacts.sink, () => ({ stepId: undefined, attach: () => undefined }), () => ledger);
    const written = (name: string): string => readFileSync(path.join(artifacts.dir, 'downloads', name), 'utf8');

    await push(download(`token=${secret}\n`, '.txt'));
    await push(download(`\uFEFF{"token":"${secret}"}\n`, 'events.JSONL'));
    await push(download('nothing to redact', 'notes.md'));
    await push(download(secret, 'blob.pdf'));
    await push({ data: new Blob([Buffer.from([0xff, 0xfe]), secret]), suggestedFilename: 'broken.txt' });
    await push({ data: new Blob([secret, Buffer.alloc(16 * 1024 * 1024)]), suggestedFilename: 'large.txt' });
    await artifacts.settle();

    expect(artifacts.records.map(({ path: file, redaction }) => [path.basename(file ?? ''), redaction])).toEqual([
      ['001.txt', 'complete'],
      ['002.jsonl', 'complete'],
      ['003.md', 'complete'],
      ['004.pdf', 'incomplete'],
      ['005.txt', 'incomplete'],
      ['006.txt', 'incomplete'],
    ]);
    expect(written('001.txt')).toBe('token=<secret:api-key>\n');
    expect(written('002.jsonl')).toBe('\uFEFF{"token":"<secret:api-key>"}\n');
    for (const served of ['004.pdf', '005.txt', '006.txt']) expect(written(served)).toContain(secret);
  });

  it('redacts a provider key but labels the download incomplete when no app secret is known to scan for', async () => {
    const key = 'sk-proj-artifact-4c9e1a7f2b6d8035';
    const ledger = new SecretLedger([], { revision: 1, values: () => [], providerKeys: () => [['OPENAI_API_KEY', key]] });
    const artifacts = createAttemptArtifacts({ artifactsRoot: directory(), segments: ['web', 'test-1', 'attempt-0'], attemptId: 'attempt-1' });
    const { session, push } = sessionRoute();
    routeDownloads(session, artifacts.sink, () => ({ stepId: undefined, attach: () => undefined }), () => ledger);
    await push(download(`key ${key}\n`, 'export.txt'));
    await artifacts.settle();
    expect(artifacts.records[0]).toMatchObject({ kind: 'download', redaction: 'incomplete' });
    expect(readFileSync(path.join(artifacts.dir, 'downloads', '001.txt'), 'utf8')).toBe('key <secret:OPENAI_API_KEY>\n');
  });

  it('attributes a late download to the step captured when the event fired', async () => {
    let activeStep: string | undefined = 'step-wait';
    const attached: string[] = [];
    const artifacts = createAttemptArtifacts({
      artifactsRoot: directory(),
      segments: ['web', 'test-1', 'attempt-0'],
      attemptId: 'attempt-1',
      currentStepId: () => activeStep,
    });
    let sink: Sink | undefined;
    const session = { downloads: { route: (next: Sink) => void (sink = next) } } as unknown as TargetSession;
    routeDownloads(session, artifacts.sink, () => {
      const captured = activeStep;
      return { stepId: captured, attach: (id) => attached.push(id) };
    }, () => undefined);

    const write = sink!(download('hello', 'report.csv'));
    activeStep = undefined;
    await (typeof write === 'function' ? write() : write);
    await artifacts.settle();

    expect(attached).toHaveLength(1);
    expect(artifacts.records[0]?.producer).toEqual({ kind: 'step', stepId: 'step-wait' });
  });
});
