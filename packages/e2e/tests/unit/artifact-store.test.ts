import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ArtifactStore, StoredArtifact } from '../../src/types/artifacts.ts';
import type { ResolvedTarget } from '../../src/config/project.ts';
import { uuidv7 } from '@e2e-dev/core/lib/internal/ids';
import { createAttemptArtifacts } from '../../src/run/artifacts.ts';
import { buildReport } from '../../src/report/build.ts';
import { assertValidReport } from '../helpers/report-schema.ts';

const roots: string[] = [];
function root(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'e2e-artifact-store-'));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function capturing(): ArtifactStore & { puts: StoredArtifact[] } {
  const puts: StoredArtifact[] = [];
  return {
    puts,
    async put(artifact) {
      puts.push(artifact);
      return { ref: `r2://bucket/${artifact.sha256.slice(0, 8)}` };
    },
  };
}

describe('createAttemptArtifacts with an ArtifactStore', () => {
  it('hands each artifact to the store as produced, with bytes, digest, and identity, and records the ref', async () => {
    const store = capturing();
    const artifacts = createAttemptArtifacts({
      artifactsRoot: root(),
      segments: ['web', 'test-1', 'attempt-0'],
      attemptId: 'att-1',
      currentStepId: () => 'step-3',
      store,
      identity: { runId: 'run-9', testId: 'test-1' },
    });
    const png = Buffer.from('not really a png');
    writeFileSync(path.join(artifacts.dir, 'shot.png'), png);
    const id = artifacts.sink.register('screenshot', 'shot.png');
    await artifacts.settle();

    expect(store.puts).toHaveLength(1);
    const put = store.puts[0]!;
    expect(put.kind).toBe('screenshot');
    expect(put.mediaType).toBe('image/png');
    expect(put.file).toBe(path.join(artifacts.dir, 'shot.png'));
    expect(Buffer.from(put.bytes).equals(png)).toBe(true);
    expect(put.size).toBe(png.byteLength);
    expect(put.sha256).toBe(createHash('sha256').update(png).digest('hex'));
    expect(put.path).toBe('web/test-1/attempt-0/shot.png');
    expect(put).toMatchObject({ runId: 'run-9', testId: 'test-1', attemptId: 'att-1', stepId: 'step-3' });

    const record = artifacts.records[0]!;
    expect(record.id).toBe(id);
    expect(record.ref).toBe(`r2://bucket/${put.sha256.slice(0, 8)}`);
    expect(record.path).toBe('web/test-1/attempt-0/shot.png');
    expect(record.size).toBe(png.byteLength);
    expect(record.sha256).toBe(put.sha256);
  });

  it('hands the store the report-owning attempt id while artifact ids still mint from the member', async () => {
    const store = capturing();
    const artifacts = createAttemptArtifacts({
      artifactsRoot: root(),
      segments: ['web', 'group', 'attempt-0'],
      attemptId: 'member-private',
      store,
      identity: { runId: 'run', testId: 'group', attemptId: 'group-attempt' },
    });
    writeFileSync(path.join(artifacts.dir, 'shot.png'), 'x');
    artifacts.sink.register('screenshot', 'shot.png');
    await artifacts.settle();
    expect(store.puts[0]!.attemptId).toBe('group-attempt');
    expect(artifacts.records[0]!.id).toBe('member-private:artifact:0');
  });

  it('keeps the local record and omits ref when the store fails, without throwing', async () => {
    const artifacts = createAttemptArtifacts({
      artifactsRoot: root(),
      segments: ['web', 't', 'attempt-0'],
      attemptId: 'a',
      store: {
        put: async () => {
          throw new Error('bucket unreachable');
        },
      },
    });
    writeFileSync(path.join(artifacts.dir, 'video.webm'), 'webm');
    artifacts.sink.register('video', 'video.webm');
    await expect(artifacts.settle()).resolves.toBeUndefined();
    const record = artifacts.records[0]!;
    expect(record.ref).toBeUndefined();
    expect(record.path).toBe('web/t/attempt-0/video.webm');
    expect(record.sha256).toBeDefined();
  });

  it('stops waiting for a store call past its time, aborts its signal, and records no ref', async () => {
    const signals: AbortSignal[] = [];
    const hang = (signal: AbortSignal): Promise<never> => {
      signals.push(signal);
      return new Promise<never>(() => undefined);
    };
    const artifacts = createAttemptArtifacts({
      artifactsRoot: root(),
      segments: ['web', 't', 'attempt-0'],
      attemptId: 'a',
      storeTimeoutMs: 50,
      store: {
        put: (_artifact, { signal }) => hang(signal),
        putLink: (_link, { signal }) => hang(signal),
      },
    });
    writeFileSync(path.join(artifacts.dir, 'shot.png'), 'x');
    artifacts.sink.register('screenshot', 'shot.png');
    artifacts.sink.link('https://provider.test/video.mp4', { mediaType: 'video/mp4', startedAt: '2026-09-09T10:00:00.000Z' });
    await artifacts.settle();
    expect(signals).toHaveLength(2);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    expect(artifacts.records.map((record) => record.ref)).toEqual([undefined, undefined]);
    expect(artifacts.records[0]!.path).toBe('web/t/attempt-0/shot.png');
  });

  it('ignores an empty ref', async () => {
    const artifacts = createAttemptArtifacts({
      artifactsRoot: root(),
      segments: ['web', 't', 'attempt-0'],
      attemptId: 'a',
      store: { put: async () => ({ ref: '' }) },
    });
    writeFileSync(path.join(artifacts.dir, 'a.png'), 'x');
    artifacts.sink.register('screenshot', 'a.png');
    await artifacts.settle();
    expect(artifacts.records[0]).toMatchObject({ path: 'web/t/attempt-0/a.png' });
    expect(artifacts.records[0]!.ref).toBeUndefined();
  });

  it('refuses a path outside the attempt directory before reading it or handing it to the store', async () => {
    const store = capturing();
    const artifactsRoot = root();
    const artifacts = createAttemptArtifacts({ artifactsRoot, segments: ['web', 'test-1', 'attempt-0'], attemptId: 'att-1', store });
    const outside = path.join(artifactsRoot, 'outside.webm');
    writeFileSync(outside, 'not the attempt\'s');
    symlinkSync(outside, path.join(artifacts.dir, 'linked.webm'));
    mkdirSync(path.join(artifacts.dir, 'video'));
    writeFileSync(path.join(artifacts.dir, 'video', 'one.webm'), 'inside');
    for (const escaping of ['../../../outside.webm', outside, 'linked.webm', '../attempt-0/video/one.webm', '', '.', 'video/one.webm\0']) {
      expect(() => artifacts.sink.register('video', escaping), escaping).toThrow(expect.objectContaining({ code: 'ENGINE_FAILURE' }));
    }
    await artifacts.settle();
    expect(artifacts.records).toEqual([]);
    expect(store.puts).toEqual([]);
  });

  it('reports an artifact under its normalized path', async () => {
    const store = capturing();
    const artifacts = createAttemptArtifacts({ artifactsRoot: root(), segments: ['web', 'test-1', 'attempt-0'], attemptId: 'att-1', store });
    mkdirSync(path.join(artifacts.dir, 'video'));
    writeFileSync(path.join(artifacts.dir, 'video', 'one.webm'), 'inside');
    artifacts.sink.register('video', './video/../video/one.webm');
    await artifacts.settle();
    expect(artifacts.records[0]?.path).toBe('web/test-1/attempt-0/video/one.webm');
    expect(store.puts[0]?.path).toBe('web/test-1/attempt-0/video/one.webm');
  });

});

describe('artifact redaction labels', () => {
  it('marks files that never appeared incomplete and keeps reports schema-valid', async () => {
    const store = capturing();
    const attemptId = uuidv7();
    const artifacts = createAttemptArtifacts({
      artifactsRoot: root(),
      segments: ['web', 'test-1', 'attempt-0'],
      attemptId,
      store,
    });
    writeFileSync(path.join(artifacts.dir, 'present.png'), 'x');
    writeFileSync(path.join(artifacts.dir, 'present.txt'), 'ok');
    artifacts.sink.register('screenshot', 'missing.png');
    artifacts.sink.register('log', 'missing.txt');
    artifacts.sink.register('download', 'missing.csv');
    artifacts.sink.register('screenshot', 'present.png');
    artifacts.sink.register('log', 'present.txt');

    for (const record of artifacts.records) {
      expect(record.path).toBeUndefined();
      expect(record.redaction).toBe('incomplete');
    }

    await artifacts.settle();

    const [missingShot, missingLog, missingDownload, presentShot, presentLog] = artifacts.records;
    for (const missing of [missingShot, missingLog, missingDownload]) {
      expect(missing?.path).toBeUndefined();
      expect(missing?.size).toBeUndefined();
      expect(missing?.sha256).toBeUndefined();
      expect(missing?.redaction).toBe('incomplete');
    }
    expect(presentShot).toMatchObject({ path: 'web/test-1/attempt-0/present.png', redaction: 'incomplete', size: 1 });
    expect(presentLog).toMatchObject({ path: 'web/test-1/attempt-0/present.txt', redaction: 'complete', size: 2 });
    expect(store.puts).toHaveLength(2);

    const target = {
      name: 'web',
      index: 0,
      platform: 'web',
      engine: undefined,
      app: { base: undefined, site: undefined, environment: 'test', identity: undefined },
    } as unknown as ResolvedTarget;
    const report = buildReport({
      runId: uuidv7(),
      config: undefined,
      startedAt: '2026-01-01T00:00:00.000Z',
      status: 'passed',
      exitCode: 0,
      results: [{
        test: {
          kind: 'test',
          title: 'missing artifacts',
          titlePath: ['missing artifacts'],
          declarationIndex: 0,
          sessions: [],
          tags: [],
          source: undefined,
          file: 'tests/case.e2e.ts',
          id: 'tests/case.e2e.ts::missing artifacts',
          serialId: undefined,
        },
        target,
        agent: 'default',
        repeat: 0,
        status: 'passed',
        selected: true,
        attempts: [{
          id: attemptId,
          index: 0,
          status: 'passed',
          startedAt: '2026-01-01T00:00:00.000Z',
          durationMs: 10,
          steps: [],
          artifacts: artifacts.records,
          secondaryErrors: [],
          cleanup: 'complete',
        }],
      }],
      serialGroups: [],
      runErrors: [],
    });
    assertValidReport(report);
  });

  it('labels each kind by what the runner masked, and hands the store that label and a video\'s start time', async () => {
    const store = capturing();
    const artifacts = createAttemptArtifacts({
      artifactsRoot: root(),
      segments: ['web', 'test-1', 'attempt-0'],
      attemptId: 'att-1',
      store,
    });
    mkdirSync(path.join(artifacts.dir, 'video'));
    writeFileSync(path.join(artifacts.dir, 'shot.png'), 'x');
    writeFileSync(path.join(artifacts.dir, 'video', 'video.webm'), 'webm bytes');
    writeFileSync(path.join(artifacts.dir, 'screen.txt'), 'text');
    const startedAt = '2026-09-09T10:00:00.000Z';
    artifacts.sink.register('screenshot', 'shot.png');
    artifacts.sink.register('video', 'video/video.webm', { startedAt });
    artifacts.sink.register('log', 'screen.txt');
    await artifacts.settle();
    expect(artifacts.records.map((record) => record.redaction)).toEqual(['incomplete', 'incomplete', 'complete']);
    expect(artifacts.records[1]).toMatchObject({ path: 'web/test-1/attempt-0/video/video.webm', size: 10, mediaType: 'video/webm', startedAt });
    expect(store.puts.find((put) => put.kind === 'screenshot')).toMatchObject({ redaction: 'incomplete' });
    expect(store.puts.find((put) => put.kind === 'video')).toMatchObject({ redaction: 'incomplete', startedAt });
  });

});
