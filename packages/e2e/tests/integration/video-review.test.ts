import { chmodSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { expect, it, vi } from 'vitest';
import { createFakeEngine } from '../helpers/fake-engine.ts';
import { engineConfig } from '../helpers/fixture-config.ts';
import { createProject, resultByTitle, runExisting, runProject, runProjectWithConfigFile } from '../helpers/run-project.ts';

const nativeReview = `
  let calls = 0;
  const provider = createOpenAI({ apiKey: 'offline-only', fetch: async () => { calls++; throw new Error('unexpected upload'); } });
  const native = { model: 'gpt-6.3-astra', prompt: 'Check movement.', provider, allowUnredactedUpload: true };`;

const recording = `import { expect, test } from 'e2e';
import 'e2e/experimental/video-review';
import { createOpenAI } from '@ai-sdk/openai';
import { recordedVideoInfo } from '@e2e-dev/core/lib/run/recordings';
import { appendFileSync } from 'node:fs';
import assert from 'node:assert/strict';

test('check recording', { video: 'off' }, async ({ app, screen }) => {
  await app.open();
  await screen.startRecording();
  const videos = await screen.stopRecording();`;

const suite = `${recording}
  ${nativeReview}
  const compare = (items) => {
    const side = { videos: items, start: 0 };
    return expect(side).toPassVideoReview({ reference: side, duration: 200, native });
  };
  const denied = /unchanged array screen.stopRecording\\(\\) returned/;
  if (videos.length > 1) {
    assert.ok('url' in videos[0]);
    await assert.rejects(compare(videos), denied);
    await assert.rejects(compare(videos.slice(1)), denied);
    assert.equal(calls, 0);
    return;
  }
  const original = videos[0].path;
  assert.equal(recordedVideoInfo(videos)?.file, original);
  const copy = await import(import.meta.resolve('@e2e-dev/core/lib/run/recordings') + '?second');
  assert.notEqual(copy.recordedVideoInfo, recordedVideoInfo);
  assert.equal(copy.recordedVideoInfo(videos)?.file, original);
  assert.equal(copy.recordedVideoInfo([...videos]), undefined);
  await assert.rejects(compare([...videos]), denied);
  videos[0].path = original + '.other.webm';
  await assert.rejects(compare(videos), denied);
  videos[0].path = original;
  appendFileSync(original, 'changed');
  await assert.rejects(compare(videos), denied);
  assert.equal(calls, 0);
});`;

it.each([false, true])('rejects altered or split recording results (includes hosted segment: %s)', async linked => {
  const fake = createFakeEngine({ video: true, videoLinks: linked ? ['https://example.invalid/segment.mp4'] : [] });
  const { project, outcome } = await runProject({ 'tests/video.e2e.ts': suite }, { config: engineConfig(fake.engine) });
  try {
    const attempt = resultByTitle(outcome, 'check recording').attempts[0]!;
    expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
    expect(attempt.artifacts.filter(a => a.kind === 'video')).toHaveLength(linked ? 2 : 1);
  } finally {
    project.cleanup();
  }
});

const denyReview = `
  ${nativeReview}
  await assert.rejects(expect(side).toPassVideoReview({ reference: side, duration: 200, native }), reason);
  assert.equal(calls, 0);`;

it.each(['static', 'unused provider', 'prepared password', 'prepared provider', 'restored'])('denies uploads after a launch with an app secret closes (%s)', async when => {
  const test = `import { expect, test } from 'e2e';
import 'e2e/experimental/video-review';
import { createOpenAI } from '@ai-sdk/openai';
import { launch, prepare } from '@e2e-dev/core';
import { recordedVideoInfo } from '@e2e-dev/core/lib/run/recordings';
import { createFakeEngine } from '../../../helpers/fake-engine.ts';
import assert from 'node:assert/strict';

test('closed launch', { video: 'off' }, async ({ app, screen }) => {
  await app.open();
  const when = '${when}';
  await screen.startRecording();
  const clean = await screen.stopRecording();
  const secrecy = await import('@e2e-dev/core/lib/run/secrecy');
  secrecy.registerProviderKey('video', 'synthetic-model-provider-key');
  assert.equal(recordedVideoInfo(clean)?.hasAppSecrets, false);

  const peer = createFakeEngine({ scene: () => [] });
  const never = () => assert.fail('the secret was read');
  if (when === 'prepared password') {
    await using owner = prepare({ ...peer.engine, redactions: () => [{ name: 'app-password', values: ['fixture-only-password'] }] });
  } else if (when === 'prepared provider') {
    await using owner = prepare(peer.engine, { secrets: { CODE: never } });
  } else if (when === 'restored') {
    secrecy.adoptSecrets(secrecy.sessionLedger({}, new Map()), [['CODE', 'fixture-only-code']]);
  } else {
    await using other = await launch(peer.engine, { secrets: { CODE: when === 'static' ? 'fixture-only-code' : never } });
  }
  const videos = clean;
  const side = { videos, start: 0 };
  const reason = /known app secrets/;
  ${denyReview}
  assert.equal(recordedVideoInfo(videos)?.hasAppSecrets, true);
  const copy = await import(import.meta.resolve('@e2e-dev/core/lib/run/secrecy') + '?second');
  assert.notEqual(copy.processHasSeenAppSecret, secrecy.processHasSeenAppSecret);
  assert.equal(copy.processHasSeenAppSecret(), true);
});`;
  const configSource = `import { createFakeEngine } from '../../helpers/fake-engine.ts';
export default { workers: 1, targets: [{ name: 'fake', engine: createFakeEngine({ video: true }).engine }] };`;
  const { project, outcome } = await runProjectWithConfigFile({ 'tests/video.e2e.ts': test }, { configSource });
  try {
    const attempt = resultByTitle(outcome, 'closed launch').attempts[0]!;
    expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
  } finally {
    project.cleanup();
  }
});

it('rejects windows past the stop request before decoding or uploading', async () => {
  const fake = createFakeEngine({ video: true });
  const test = `${recording}
  const side = { videos, start: 10_000 };
  videos[0].startedAt = new Date(0).toISOString();
  const reason = /continuous coverage/;
  ${denyReview}
});`;
  const { project, outcome } = await runProject({ 'tests/video.e2e.ts': test }, { config: engineConfig(fake.engine) });
  try {
    const attempt = resultByTitle(outcome, 'check recording').attempts[0]!;
    expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
  } finally {
    project.cleanup();
  }
});

it('denies native video review for a file app without any secrets', async () => {
  const project = createProject({
    'index.html': '<h1>Private material</h1>',
    'tests/video.e2e.ts': `${recording}
  assert.equal(videos.length, 1);
  assert.ok(videos[0].path.endsWith('.webm'));
  assert.equal(recordedVideoInfo(videos), undefined);
  const side = { videos, start: 0 };
  const reason = /one WebM the web engine recorded from an HTTP/;
  ${denyReview}
});`,
  });
  try {
    const app = { url: pathToFileURL(path.join(project.dir, 'index.html')).href };
    const fake = createFakeEngine({ video: true, app });
    const outcome = await runExisting(project, { config: engineConfig(fake.engine) });
    const attempt = resultByTitle(outcome, 'check recording').attempts[0]!;
    expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
  } finally {
    project.cleanup();
  }
});

it.each([
  [0, 200, /set E2E_FFMPEG_PATH/],
  [1500, 1200, /continuous coverage up to the end/],
])('checks a clean recording against the time stop was requested (recorder takes %i ms to stop)', async (stopMs, duration, reason) => {
  // oxlint-disable-next-line e2e/no-test-sleep -- models a recorder that is slow to flush
  const fake = createFakeEngine({ video: true, onStopVideo: () => delay(stopMs) });
  const test = `${recording.replace('await screen.startRecording();', 'await screen.startRecording();\n  await new Promise(resolve => setTimeout(resolve, 300));')}
  delete process.env.E2E_FFMPEG_PATH;
  ${nativeReview}
  const side = { videos, start: 0 };
  await assert.rejects(expect(side).toPassVideoReview({ reference: side, duration: ${duration}, native }), ${String(reason)});
  assert.equal(calls, 0);
});`;
  const { project, outcome } = await runProject({ 'tests/video.e2e.ts': test }, { config: engineConfig(fake.engine) });
  try {
    const attempt = resultByTitle(outcome, 'check recording').attempts[0]!;
    expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
  } finally {
    project.cleanup();
  }
});

it.each([
  ['app.close()', /continuous coverage up to the end/],
  ['app.open({ restart: true })', /continuous coverage up to the end/],
  ['context.storage.clear()', /continuous coverage up to the end/],
  ['context.storage.set(await context.storage.get())', /continuous coverage up to the end/],
  ['screen.close()', /continuous coverage up to the end/],
  ['app.close(); await new Promise(resolve => setTimeout(resolve, 1500)); await context.storage.clear()', /continuous coverage up to the end/],
  ['(await context.newScreen()).close()', /set E2E_FFMPEG_PATH/],
])('ends coverage only when %s closes the recorded page', async (close, reason) => {
  const fake = createFakeEngine({ video: true, screens: { open: true }, navigation: true, storage: true });
  const test = `${recording.replace('async ({ app, screen })', 'async ({ app, context, screen })').replace('await screen.startRecording();', `await screen.startRecording();
  await new Promise(resolve => setTimeout(resolve, 300));
  await ${close};
  await new Promise(resolve => setTimeout(resolve, 1500));`)}
  delete process.env.E2E_FFMPEG_PATH;
  ${nativeReview}
  const side = { videos, start: 0 };
  const compare = duration => expect(side).toPassVideoReview({ reference: side, duration, native });
  await assert.rejects(compare(200), /set E2E_FFMPEG_PATH/);
  await assert.rejects(compare(1600), ${String(reason)});
  assert.equal(calls, 0);
});`;
  const { project, outcome } = await runProject({ 'tests/video.e2e.ts': test }, { config: engineConfig(fake.engine) });
  try {
    const attempt = resultByTitle(outcome, 'check recording').attempts[0]!;
    expect(attempt.status, JSON.stringify(attempt.error)).toBe('passed');
  } finally {
    project.cleanup();
  }
});

const mediaTool = `#!${process.execPath}
const frames = Array.from({ length: 20 }, (_, i) => ({ best_effort_timestamp_time: String(i / 25) }));
process.stdout.write(process.argv[1].endsWith('ffprobe') ? JSON.stringify({ streams: [{ width: 800, height: 480 }], frames }) : 'clip');
`;

async function runInSession(root: string, cancelled: boolean) {
  const load = <T>(file: string): Promise<T> => import(new URL(`../../dist/${file}.js`, import.meta.url).href);
  const { openStandaloneSession } = await load<typeof import('../../src/session/standalone.ts')>('session/standalone');
  const { selectStandaloneTest } = await load<typeof import('../../src/run/standalone-test.ts')>('run/standalone-test');
  const { resolveConfig } = await load<typeof import('../../src/config/resolve-run.ts')>('config/resolve-run');
  const { engine } = createFakeEngine({ video: true });
  const config = resolveConfig({ targets: [{ name: 'fake', engine }] }, { projectRoot: root, env: {} });
  const target = config.targets[0]!;
  const cancel = new AbortController();
  const test = await selectStandaloneTest(config, target, 'tests/video.e2e.ts', 'video-session');
  const session = await openStandaloneSession({ config, target, headed: false, env: {}, signal: cancel.signal, timeoutMs: 60_000, test });
  if (cancelled) void vi.waitUntil(() => existsSync(path.join(root, 'reviewing.txt')), { timeout: 15_000 }).then(() => { cancel.abort(); });
  const [ran] = await Promise.allSettled([session.test!.run()]);
  const closing = await session.close();
  if (ran.status === 'fulfilled') return ran.value;
  return { error: ran.reason as { readonly code: string }, secondaryErrors: closing };
}

it.skipIf(process.platform === 'win32').each([
  ['timeout', 'e2e run'],
  ['not awaited', 'e2e run'],
  ['not awaited', 'a session'],
  ['cancelled', 'a session'],
])('waits for the upload to be deleted and reports a failed deletion (%s in %s)', async (when, host) => {
  const project = createProject({
    ffmpeg: mediaTool,
    ffprobe: mediaTool,
    'tests/video.e2e.ts': `import { expect, test } from 'e2e';
import 'e2e/experimental/video-review';
import { createOpenAI } from '@ai-sdk/openai';
import { appendFileSync } from 'node:fs';
import path from 'node:path';

const log = path.join(import.meta.dirname, '../requests.txt');
const reviewing = Promise.withResolvers();
const provider = createOpenAI({ apiKey: 'offline-only', fetch: async (url, init) => {
  if (init.method === 'DELETE') {
    await new Promise(resolve => setTimeout(resolve, 300));
    appendFileSync(log, 'deleted');
    return Response.json({ id: 'file-1', object: 'file', deleted: false });
  }
  if (String(url).endsWith('/files')) return Response.json({ id: 'file-1', object: 'file', bytes: 4, purpose: 'user_data' });
  reviewing.resolve();
  appendFileSync(path.join(import.meta.dirname, '../reviewing.txt'), 'reviewing');
  return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }));
} });
test('review', { video: 'off', timeout: ${when === 'timeout' ? 5000 : 20_000} }, async ({ app, screen }) => {
  await app.open();
  await screen.startRecording();
  await new Promise(resolve => setTimeout(resolve, 300));
  const side = { videos: await screen.stopRecording(), start: 0 };
  const native = { provider, model: 'gpt-6.3-astra', prompt: 'Check movement.', allowUnredactedUpload: true };
  const pending = expect(side).toPassVideoReview({ reference: side, duration: 200, native });
  if (${when === 'not awaited'}) await reviewing.promise;
  else await pending;
});`,
  });
  try {
    for (const tool of ['ffmpeg', 'ffprobe']) chmodSync(path.join(project.dir, tool), 0o755);
    vi.stubEnv('E2E_FFMPEG_PATH', path.join(project.dir, 'ffmpeg'));
    const attempt = host === 'a session'
      ? await runInSession(project.dir, when === 'cancelled')
      : resultByTitle(await runExisting(project, { config: engineConfig(createFakeEngine({ video: true }).engine) }), 'review').attempts[0]!;
    expect(attempt.error?.code, JSON.stringify(attempt.error)).toBe({ timeout: 'TEST_TIMEOUT', 'not awaited': 'STEP_NOT_AWAITED', cancelled: 'CANCELLED' }[when]);
    expect(readFileSync(path.join(project.dir, 'requests.txt'), 'utf8')).toBe('deleted');
    expect(attempt.secondaryErrors.map(error => error.message)).toEqual([expect.stringMatching(/deletion was not confirmed\. Submitted filename comparison-/)]);
  } finally {
    vi.unstubAllEnvs();
    project.cleanup();
  }
});
