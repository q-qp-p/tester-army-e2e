import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createOpenAI, openai } from '@ai-sdk/openai';
import { registerTelemetry } from 'ai';
import { beforeEach, expect, it, vi } from 'vitest';
import { AgentError } from '@e2e-dev/core/lib/agent/error';
import { DEFAULT_PASS_OPTIONS } from '@e2e-dev/core/lib/config/validate';
import type { E2EError } from '@e2e-dev/core/lib/internal/errors';
import { Deadline } from '@e2e-dev/core/lib/internal/time';
import { registerProviderKey } from '@e2e-dev/core/lib/run/secrecy';
import { AttemptBudget } from '@e2e-dev/core/lib/run/budget';
import '../../src/experimental/video-review.ts';
import { publishAttempt } from '../../src/expect/attempt.ts';
import { SoftFailures } from '../../src/expect/soft.ts';
import { expect as checkVideo } from '../../src/expect/index.ts';
import { currentPollScope, PollScope, runInPollScope } from '../../src/expect/poll-scope.ts';
import { preparePair } from '../../src/expect/video-media.ts';
import { reviewVideo } from '../../src/expect/video-review.ts';
import { runningSuiteHook } from '../../src/internal/test-timeout.ts';
import { runHook } from '../../src/run/realm.ts';
import { SuiteHooks, type SuiteHooksContext } from '../../src/run/suite-hooks.ts';
import type { VideoAssertionOptions } from '../../src/experimental/video-review.ts';

vi.mock('../../src/expect/video-media.ts', () => ({
  preparePair: vi.fn(async () => ({ bytes: Buffer.from('silent video'), width: 1600, height: 480 })),
}));

beforeEach(() => { vi.clearAllMocks(); });

const side = { videos: [], start: 0 };
const review = (native: VideoAssertionOptions['native']) => reviewVideo(side, { reference: side, duration: 200, native });
const model = 'gpt-6.3-astra';
const fileId = 'file-synthetic';
const defect = { outcome: 'defect', fromMs: 40, toMs: 120, evidence: 'The right panel vanishes.' };
const reviewed = defect;

function read() {
  return {
    id: 'read', type: 'video_read_call', execution: 'server', status: 'completed', call_id: 'reader', file_id: fileId,
    start_seconds: 0, end_seconds: 0.2, modalities: ['frames'], frames: { fps: 25 },
  };
}

function images() {
  return {
    id: 'result', type: 'video_read_call_output', call_id: 'reader', execution: 'server', status: 'completed',
    output: { frames: Array.from({ length: 5 }, (_, i) => ({ timestamp_seconds: i / 25, image_url: 'data:image/jpeg;base64,/9j/2Q==' })) },
  };
}

function fixture({ id = fileId, filename, output = [{ ...read(), file_id: id }, images()], answer = defect, deleted = true, fail = '', status = 503, deleteId = id, incomplete, onUpload, onReview }: {
  id?: string;
  filename?: string;
  incomplete?: 'max_output_tokens' | 'content_filter';
  status?: number;
  output?: unknown[];
  answer?: string | { outcome: string; fromMs: number | null; toMs: number | null; evidence: string };
  deleted?: boolean;
  fail?: string;
  deleteId?: string;
  onUpload?: () => void;
  onReview?: (signal: AbortSignal) => Promise<void>;
} = {}) {
  const requests: string[] = [];
  const filenames: string[] = [];
  const prompts: string[] = [];
  const provider = createOpenAI({
    name: 'offline-openai', apiKey: 'offline-only', baseURL: 'https://video.invalid/v1',
    fetch: async (url, init) => {
      const path = new URL(String(url)).pathname;
      requests.push(`${init?.method} ${path}`);
      if (path === '/v1/files') {
        const form = init?.body as FormData;
        assert.equal(form.get('expires_after[seconds]'), '3600');
        assert.equal(form.get('purpose'), 'user_data');
        filenames.push((form.get('file') as File).name);
        assert.equal((form.get('file') as File).type, 'video/mp4');
        onUpload?.();
        if (path === fail && status === 503) throw new Error('private upload detail');
        if (path === fail && status === 200) return new Response('{"id":"file-', { headers: { 'content-type': 'application/json' } });
        if (path === fail) return Response.json({ error: { message: 'private upload detail' } }, { status });
        return Response.json({ id, filename, object: 'file', bytes: 12, purpose: 'user_data' });
      }
      if (path === fail) return Response.json({ error: { message: 'private error detail' } }, { status });
      if (path === '/v1/files/' + id) return Response.json({ id: deleteId, object: 'file', deleted });
      const request = JSON.parse(String(init?.body));
      prompts.push(request.input[0].content[1].text);
      await onReview?.(init!.signal!);
      expect(request).toMatchObject({ model, store: false, tools: [{ type: 'video_read', execution: 'server' }] });
      expect(request.text.format).toMatchObject({ type: 'json_schema', schema: { required: ['outcome', 'fromMs', 'toMs', 'evidence'] } });
      expect(request.input[0].content[0]).toEqual({ type: 'input_video_reference', execution: 'server', file_id: id });
      expect(request.input[0].content[1].text).toMatch(/reference on the left.*candidate on the right.*Watch the panel/);
      expect(request.input[0].content[1].text).toContain('Do not crop. Use the original dimensions or, for wider videos, a width of 960 pixels with the same aspect ratio. Omit compression or set it to 0.05.');
      return Response.json({
        id: 'resp', status: incomplete ? 'incomplete' : 'completed', object: 'response', model, created_at: 1,
        incomplete_details: incomplete ? { reason: incomplete } : null,
        usage: { input_tokens: 5, output_tokens: 5, total_tokens: 10 },
        output: [...output, {
          id: 'answer', type: 'message', role: 'assistant', status: 'completed',
          content: [{ type: 'output_text', annotations: [], text: typeof answer === 'string' ? answer : JSON.stringify(answer) }],
        }],
      });
    },
  });
  const native = { provider, model, prompt: 'Watch the panel', allowUnredactedUpload: true } as const;
  return { native, requests, filenames, prompts, id };
}

const sequence = ['POST /v1/files', 'POST /v1/responses', 'DELETE /v1/files/' + fileId];

const verdictOf = (outcome: string) => outcome === 'defect' ? defect : { ...defect, outcome, fromMs: null, toMs: null };

it.each([
  ['ok', false],
  ['defect', true],
] as const)('passes on a verified %s verdict once (negated %s)', async (outcome, negated) => {
  const { native, requests } = fixture({ answer: verdictOf(outcome) });
  const candidate = { videos: [], start: 80 };
  const check = checkVideo(candidate, 'Checkout');
  await expect((negated ? check.not : check).toPassVideoReview({ reference: side, duration: 200, native })).resolves.toBeUndefined();
  expect(preparePair).toHaveBeenCalledExactlyOnceWith(side, candidate, 200, undefined);
  expect(requests).toEqual(sequence);
});

it.each([
  ['defect', false, 'found a defect from 40 to 120 ms after start: The right panel vanishes.'],
  ['ok', true, 'found no defect: The right panel vanishes.'],
  ['uncertain', false, 'failed because the video review was uncertain: The right panel vanishes.'],
  ['uncertain', true, 'failed because the video review was uncertain: The right panel vanishes.'],
] as const)('fails on a verified %s verdict once (negated %s)', async (outcome, negated, failure) => {
  const { native, requests } = fixture({ answer: verdictOf(outcome) });
  const candidate = { videos: [], start: 80 };
  const check = checkVideo(candidate, 'Checkout');
  const assertion = (negated ? check.not : check).toPassVideoReview({ reference: side, duration: 200, native });
  await expect(assertion).rejects.toMatchObject({
    code: outcome === 'uncertain' ? 'ASSERTION_INCONCLUSIVE' : 'ASSERTION_FAILED',
    message: `Checkout: expect(...).${negated ? 'not.' : ''}toPassVideoReview() ${failure}`,
  });
  expect(preparePair).toHaveBeenCalledExactlyOnceWith(side, candidate, 200, undefined);
  expect(requests).toEqual(sequence);
});

it('treats a defect at one instant as a defect', async () => {
  const answer = { ...defect, fromMs: 80, toMs: 80 };
  const options = (native: VideoAssertionOptions['native']) => ({ reference: side, duration: 200, native });
  await expect(checkVideo(side).toPassVideoReview(options(fixture({ answer }).native))).rejects.toMatchObject({
    code: 'ASSERTION_FAILED',
    message: 'expect(...).toPassVideoReview() found a defect at 80 ms after start: The right panel vanishes.',
  });
  await expect(checkVideo(side).not.toPassVideoReview(options(fixture({ answer }).native))).resolves.toBeUndefined();
  await expect(review(fixture({ answer, deleted: false }).native)).rejects.toThrow('The review answered defect at 80 ms: The right panel vanishes.');
});

it('reads recordings whose fields are getters', async () => {
  class Window {
    get videos() { return []; }
    get start() { return 80; }
  }
  await checkVideo(new Window()).not.toPassVideoReview({ reference: new Window(), duration: 200, native: fixture().native });
  const copied = { videos: [], start: 80 };
  expect(preparePair).toHaveBeenCalledExactlyOnceWith(copied, copied, 200, undefined);
});

it.each(['toPass', 'negated', 'poll', 'nested'] as const)('refuses native video inside %s before preparing or uploading either clip', async (mode) => {
  const { native, requests } = fixture();
  const options = { timeout: 500, intervals: [10] };
  const block = vi.fn(async () => {
    await checkVideo(side).toPassVideoReview({ reference: side, duration: 200, native });
    return true;
  });
  const poll = () => checkVideo.poll(block, options).toBe(true);
  const run = () => {
    if (mode === 'poll') return poll();
    if (mode === 'nested') return checkVideo(poll).toPass(options);
    if (mode === 'negated') return checkVideo(block).not.toPass(options);
    return checkVideo(block).toPass(options);
  };

  await expect(run()).rejects.toMatchObject({
    code: 'INVALID_ARGUMENT',
    message: expect.stringContaining('expect(...).toPassVideoReview() cannot run inside toPass or expect.poll'),
  });
  expect(block).toHaveBeenCalledOnce();
  expect(preparePair).not.toHaveBeenCalled();
  expect(requests).toEqual([]);
});

it('rejects a negated retry before validating review options', async () => {
  const { native, requests } = fixture();
  const valid = { reference: side, duration: 200, native };
  const checks = [
    // @ts-expect-error JavaScript callers can pass an unsupported option
    () => checkVideo(side).toPassVideoReview({ ...valid, timeout: 500 }),
    // @ts-expect-error a missing recording is invalid even inside a retry
    () => checkVideo(side).toPassVideoReview({ ...valid, reference: undefined }),
  ];
  for (const check of checks) {
    await expect(checkVideo(check).not.toPass({ timeout: 500 })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT', message: expect.stringContaining('toPass or expect.poll'),
    });
  }
  expect(preparePair).not.toHaveBeenCalled();
  expect(requests).toEqual([]);
});

it('never interprets missing evidence or a cleanup failure as a successful negation', async () => {
  for (const options of [{ output: [] }, { deleted: false }]) {
    const { native, requests } = fixture(options);
    await expect(checkVideo(side).not.toPassVideoReview({ reference: side, duration: 200, native })).rejects.toThrow(
      'output' in options ? 'did not read every frame' : 'deletion was not confirmed',
    );
    expect(requests).toEqual(sequence);
  }
});

it('tracks abandoned work and cannot upload after the phase ends during encoding', async () => {
  const { native, requests } = fixture();
  const scope = new PollScope('the test body');
  let abandoned: ReturnType<PollScope['close']>;
  vi.mocked(preparePair).mockImplementationOnce(async () => {
    abandoned = scope.close();
    return { bytes: Buffer.from('cancelled video'), width: 1600, height: 480 };
  });
  const work = runInPollScope(scope, () => checkVideo(side).toPassVideoReview({ reference: side, duration: 200, native }));
  await expect(work).rejects.toThrow();
  expect(abandoned).toMatchObject({ code: 'STEP_NOT_AWAITED', message: expect.stringContaining('expect(...).toPassVideoReview()') });
  expect(preparePair).toHaveBeenCalledOnce();
  expect(vi.mocked(preparePair).mock.calls[0]?.[3]?.aborted).toBe(true);
  expect(requests).toEqual([]);
});

it('deletes a clip when the phase ends during upload, without starting a model request', async () => {
  const scope = new PollScope('the test body');
  const { native, requests } = fixture({ onUpload: () => scope.close() });
  const work = runInPollScope(scope, () => checkVideo(side).toPassVideoReview({ reference: side, duration: 200, native }));
  await expect(work).rejects.toMatchObject({ code: 'CANCELLED' });
  expect(requests).toEqual(['POST /v1/files', 'DELETE /v1/files/' + fileId]);
});

async function inAttempt<T>(run: (attempt: { cancel(): void; secondary: E2EError[] }) => Promise<T>): Promise<T> {
  const cancel = new AbortController();
  const end = new AbortController();
  const secondary: E2EError[] = [];
  publishAttempt({
    attemptId: 'video', testKind: 'test', assertionTimeout: 5000, budget: new AttemptBudget(cancel.signal, new Deadline(10_000)),
    soft: new SoftFailures(), toPass: DEFAULT_PASS_OPTIONS, pollIntervals: DEFAULT_PASS_OPTIONS.intervals, recordSecondaryError: error => { secondary.push(error); },
  }, end.signal);
  try {
    return await run({ cancel: () => cancel.abort(), secondary });
  } finally {
    end.abort();
  }
}

it('honors the attempt cancellation even before the assertion scope closes', async () => {
  const { native, requests } = fixture();
  await inAttempt(async ({ cancel }) => {
    const work = checkVideo(side).toPassVideoReview({ reference: side, duration: 200, native });
    cancel();
    await expect(work).rejects.toMatchObject({ name: 'AbortError' });
  });
  expect(preparePair).not.toHaveBeenCalled();
  expect(requests).toEqual([]);
});

it('reports an interrupted review that is still awaited once', async () => {
  const errors = await inAttempt(async ({ cancel, secondary }) => {
    const { native } = fixture({ deleted: false, onReview: async () => { cancel(); } });
    await expect(checkVideo(side).toPassVideoReview({ reference: side, duration: 200, native })).rejects.toThrow('deletion was not confirmed');
    return secondary;
  });
  expect(errors).toEqual([]);
});

it('never reports a call from a finished phase on the attempt that is running now', async () => {
  const { native, requests } = fixture();
  const finished = new PollScope('the test body');
  finished.close();
  const errors = await inAttempt(async ({ secondary }) => {
    const late = runInPollScope(finished, () => checkVideo(side).toPassVideoReview({ reference: side, duration: 200, native: { ...native, model: 'gpt-6.2-sol' } }));
    await expect(late).rejects.toMatchObject({ name: 'AbortError' });
    return secondary;
  });
  expect(errors).toEqual([]);
  expect(requests).toEqual([]);
});

it.each([
  [true, /^$/],
  [false, /^Video review was cancelled\. Video upload deletion was not confirmed\. Submitted filename comparison-/],
])('keeps an abandoned phase open until the upload is deleted and records a failed deletion (deleted: %s)', async (deleted, expected) => {
  const scope = new PollScope('the test body');
  const { native, requests } = fixture({
    deleted,
    onReview: signal => new Promise((_, reject) => {
      signal.addEventListener('abort', () => { reject(signal.reason); }, { once: true });
      scope.close();
    }),
  });
  const errors = await inAttempt(async ({ secondary }) => {
    runInPollScope(scope, () => checkVideo(side).toPassVideoReview({ reference: side, duration: 200, native })).catch(() => undefined);
    await vi.waitUntil(() => requests.includes('POST /v1/responses'));
    await scope.settle();
    return secondary.map(error => error.message);
  });
  expect(requests).toEqual(sequence);
  expect(errors.join()).toMatch(expected);
});

it('rejects invalid matcher options before any media or model work', async () => {
  const { native, requests } = fixture();
  const valid = { reference: side, duration: 200, native };
  for (const [options, diagnostic] of [
    [undefined, 'requires native video review'],
    [{}, 'requires native video review'],
    [{ duration: 200, native }, 'candidate and reference recordings'],
    [{ ...valid, timeout: 500 }, 'timeout'],
    [{ ...valid, native: { ...native, retry: true } }, 'toPassVideoReview() native'],
  ] as const) {
    // @ts-expect-error JavaScript callers can omit options or pass unsupported settings
    await expect(checkVideo(side).toPassVideoReview(options)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining(diagnostic) });
  }
  // @ts-expect-error no recorded window
  await expect(checkVideo(null).toPassVideoReview(valid)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  expect(preparePair).not.toHaveBeenCalled();
  expect(requests).toEqual([]);
});

it('reviews what each call was given when overlapping calls share the same objects', async () => {
  const { native, prompts } = fixture();
  const candidate = { videos: [], start: 0 };
  const settings = { ...native, prompt: 'Watch the panel first' };
  const options = { reference: side, duration: 200, native: settings };
  const first = checkVideo(candidate).not.toPassVideoReview(options);
  candidate.start = 600;
  settings.prompt = 'Watch the panel second';
  await Promise.all([first, checkVideo(candidate).not.toPassVideoReview(options)]);
  expect(vi.mocked(preparePair).mock.calls.map(([, { start }]) => start)).toEqual([0, 600]);
  expect(new Set(prompts.map(text => /panel (first|second)/.exec(text)?.[1]))).toEqual(new Set(['first', 'second']));
});

it('masks a known provider key in the prompt before sending it', async () => {
  const key = 'synthetic-provider-key-for-the-prompt';
  registerProviderKey('video', key);
  const { native, prompts } = fixture();
  await review({ ...native, prompt: `Watch the panel ${key}` });
  expect(prompts).toEqual([expect.stringContaining('Watch the panel <secret:video>')]);
  expect(prompts.join()).not.toContain(key);
});

it('keeps the review out of AI traces, which would store every unmasked frame', async () => {
  const seen = vi.fn();
  registerTelemetry({ onStart: seen, onEnd: seen, onLanguageModelCallEnd: seen });
  try {
    await review(fixture().native);
    expect(seen).not.toHaveBeenCalled();
  } finally {
    globalThis.AI_SDK_TELEMETRY_INTEGRATIONS = undefined;
  }
});

it.each([undefined, new Error('hook failed')])('waits for held cleanup before a hook ends (%s)', async failure => {
  const cleaned = vi.fn();
  const [result] = await Promise.allSettled([runHook('hook', () => {
    currentPollScope()!.holdForCleanup(new Promise(resolve => { setImmediate(resolve); }).then(cleaned));
    if (failure) throw failure;
  }, 1000)]);
  expect(result).toMatchObject(failure ? { reason: failure } : { status: 'fulfilled' });
  expect(cleaned).toHaveBeenCalledOnce();
});

it('adds a failed deletion to a hook error whose message is read-only', async () => {
  const context = { config: { assertionTimeout: 1000, toPass: DEFAULT_PASS_OPTIONS }, interruptSignal: new AbortController().signal, services: {}, target: {} };
  const hooks = new SuiteHooks(context as unknown as SuiteHooksContext);
  const failed = hooks.within('hook', 1000, { name: 'a hook', settable: false }, async () => {
    runningSuiteHook()!.recordSecondaryError(new AgentError('MODEL_PROVIDER_FAILED', 'deletion was not confirmed'));
    throw AbortSignal.abort().reason;
  });
  await expect(failed).rejects.toThrow(/aborted\ndeletion was not confirmed$/);
});

it('requires explicit consent before preparing or uploading a clip', async () => {
  const { native, requests } = fixture();
  const unconfirmed = { ...native, allowUnredactedUpload: 'true' };
  // @ts-expect-error a string cannot grant upload consent
  await expect(checkVideo(side).toPassVideoReview({ reference: side, duration: 200, native: unconfirmed })).rejects.toThrow('allowUnredactedUpload');
  expect(preparePair).not.toHaveBeenCalled();
  expect(requests).toEqual([]);
});

it.each(['gpt-6.2-sol', 'unrecognized-model'])('refuses %s before preparing media', async unsupported => {
  const { native, requests } = fixture();
  await expect(checkVideo(side).toPassVideoReview({ reference: side, duration: 200, native: { ...native, model: unsupported } })).rejects.toMatchObject({
    code: 'MODEL_UNAVAILABLE', message: expect.stringContaining('No native video support'),
  });
  expect(preparePair).not.toHaveBeenCalled();
  expect(requests).toEqual([]);
});

const cannotRead = { inputs: { video: true }, tools: { videoRead: false } };

it.each([
  ['no video reader', { openai, openaiModelCapabilities: () => ({ endpoints: { responses: { capabilities: cannotRead } } }) }],
  ['no catalog', { openai, openaiModelCapabilities: undefined }],
] as const)('requires both SDK capabilities before upload (%s)', async (_, adapter) => {
  const { native, requests } = fixture();
  vi.doMock('@ai-sdk/openai', () => adapter);
  try {
    await expect(checkVideo(side).toPassVideoReview({ reference: side, duration: 200, native })).rejects.toThrow('No native video support');
    expect(preparePair).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
  } finally {
    vi.doUnmock('@ai-sdk/openai');
  }
});

const unread = /^Video review: the model did not read every frame, so its verdict was not used\.$/;

it.each([
  ['no reads', []],
  ['lower frame rate', [{ ...read(), frames: { fps: 10 } }, images()]],
  ['audio only', [{ ...read(), modalities: ['audio'] }, images()]],
  ['a different upload', [{ ...read(), file_id: 'file-other' }, images()]],
  ['only one side', [{ ...read(), frames: { fps: 25, crop: { x: 0, y: 0, width: 100, height: 120 } } }, images()]],
  ['thumbnail frames', [{ ...read(), frames: { fps: 25, size: { width: 64, height: 18 } } }, images()]],
  ['an unsupported compression setting', [{ ...read(), compression: 0.5 }, images()]],
  ['duplicate timestamps', [read(), { ...images(), output: { frames: images().output.frames.map(f => ({ ...f, timestamp_seconds: 0 })) } }]],
  ['a frame past the window', [read(), { ...images(), output: { frames: images().output.frames.map(f => ({ ...f, timestamp_seconds: f.timestamp_seconds + 0.04 })) } }]],
  ['off-grid times', [read(), { ...images(), output: { frames: images().output.frames.map(f => ({ ...f, timestamp_seconds: f.timestamp_seconds + 0.01 })) } }]],
  ['a missing frame', [read(), { ...images(), output: { frames: images().output.frames.slice(1) } }]],
  ['timestamps without images', [read(), { ...images(), output: { frames: images().output.frames.map(({ timestamp_seconds }) => ({ timestamp_seconds })) } }]],
] as const)('rejects %s and deletes the upload', async (_, output) => {
  const { native, requests } = fixture({ output: [...output] });
  await expect(review(native)).rejects.toThrow(unread);
  expect(requests).toEqual(sequence);
});

it.each([
  ['two results', [read(), images(), { ...images(), id: 'duplicate' }]],
  ['two reads of the same upload', [read(), { ...read(), id: 'second' }, images()]],
  ['a blank call ID', [{ ...read(), call_id: ' ' }, { ...images(), call_id: ' ' }]],
] as const)('reports ambiguous read evidence (%s) and deletes the upload', async (_, output) => {
  const { native, requests } = fixture({ output: [...output] });
  await expect(review(native)).rejects.toThrow(/do not match their results\.$/);
  expect(requests).toEqual(sequence);
});

it('hides the SDK error for an unrelated tool result and deletes the upload', async () => {
  const { native, requests } = fixture({ output: [read(), { ...images(), call_id: 'other' }] });
  await expect(review(native)).rejects.toThrow(/^Video review failed\.$/);
  expect(requests).toEqual(sequence);
});

it('shows the evidence as one short line without control characters, known keys or the file ID', async () => {
  const key = 'synthetic-provider-key-in-evidence';
  registerProviderKey('video', key);
  const { native } = fixture({ answer: { ...defect, evidence: `Shows ${key} in ${fileId}\n\u0007\u001b[31mred ${'x'.repeat(400)}` } });
  const { evidence } = await review(native);
  expect(evidence).toMatch(/^Shows <secret:video> in \[file\] \uFFFDred x+\.\.\.$/);
  expect(evidence).toHaveLength(303);
});

it('hides a file ID or key that control sequences split', async () => {
  const key = 'synthetic-provider-key-split-by-escapes';
  registerProviderKey('video', key);
  const split = (text: string) => `${text.slice(0, 8)}\u001b[31m${text.slice(8)}`;
  const { native } = fixture({ answer: { ...defect, evidence: `Shows ${split(key)} in ${split(fileId)}.` } });
  await expect(review(native)).resolves.toMatchObject({ evidence: 'Shows <secret:video> in [file].' });
});

function sizedRead(w: number, h: number, width: number, height: number) {
  vi.mocked(preparePair).mockResolvedValueOnce({ bytes: Buffer.from('silent video'), width: w, height: h });
  return fixture({ output: [{ ...read(), frames: { fps: 25, size: { width, height } }, compression: 0.05 }, images()] });
}

it.each([
  [1600, 480, 1600, 480],
  [1600, 480, 960, 288],
  [1280, 442, 960, 331],
  [1280, 442, 960, 332],
] as const)('accepts the %i x %i composite read at %i x %i', async (w, h, width, height) => {
  const { native, requests } = sizedRead(w, h, width, height);
  await expect(review(native)).resolves.toEqual(reviewed);
  expect(requests).toEqual(sequence);
});

it.each([
  [1600, 480, 960, 287],
  [1600, 480, 800, 288],
  [1600, 480, 3200, 960],
  [800, 240, 960, 288],
] as const)('rejects the %i x %i composite read at %i x %i', async (w, h, width, height) => {
  const { native, requests } = sizedRead(w, h, width, height);
  await expect(review(native)).rejects.toThrow(unread);
  expect(requests).toEqual(sequence);
});

it('counts the original frames when a separate thumbnail read is also present', async () => {
  const output = [
    { ...read(), frames: { fps: 25, size: { width: 64, height: 18 } } }, images(),
    { ...read(), id: 'full', call_id: 'full', frames: { fps: 25, size: null, crop: null }, compression: null },
    { ...images(), id: 'original', call_id: 'full' },
  ];
  const { native, requests } = fixture({ output });
  await expect(review(native)).resolves.toEqual(reviewed);
  expect(requests).toEqual(sequence);
});

it('uses a full read that follows a failed one', async () => {
  const output = [read(), { ...images(), output: 'The read failed.' }, { ...read(), id: 'again', call_id: 'again' }, { ...images(), id: 'read', call_id: 'again' }];
  const { native, requests } = fixture({ output });
  await expect(review(native)).resolves.toEqual(reviewed);
  expect(requests).toEqual(sequence);
});

it('combines adjacent server reads and counts overlapping frames once', async () => {
  const first = images().output.frames.slice(0, 3);
  const last = images().output.frames.slice(2);
  const output = [
    { ...read(), end_seconds: 0.12 }, { ...images(), output: { frames: first } },
    { ...read(), id: 'second', call_id: 'second', start_seconds: 0.08 },
    { ...images(), id: 'rest', call_id: 'second', output: { frames: last } },
  ];
  const { native } = fixture({ output, answer: { ...defect, fromMs: 0, toMs: 200 } });
  await expect(review(native)).resolves.toMatchObject({ outcome: 'defect', fromMs: 0, toMs: 200 });
});

it.each([
  { toMs: 201 }, { fromMs: -1 }, { fromMs: 160 }, { fromMs: 200, toMs: 200 }, { fromMs: null }, { toMs: null }, { evidence: '  ' },
  { outcome: 'ok', fromMs: null }, { outcome: 'uncertain', toMs: null },
])('rejects invalid review fields %j and deletes the upload', async fields => {
  const { native, requests } = fixture({ answer: { ...defect, ...fields } });
  const reason = 'evidence' in fields ? 'gave no reason for its verdict' : 'gave an invalid defect time range';
  await expect(review(native)).rejects.toThrow(reason);
  expect(requests).toEqual(sequence);
});

const rejectedKey = '; the provider rejected the credential the model instance was created with: check the variable the provider package reads, or the key passed at construction.';

it.each([
  ['/v1/responses', 401, `Video review failed (HTTP 401)${rejectedKey}`, sequence],
  ['/v1/responses', 503, 'Video review failed (HTTP 503).', sequence],
  ['/v1/files', 401, `Video upload failed (HTTP 401)${rejectedKey}`, sequence.slice(0, 1)],
] as const)('names a failed %s request with HTTP %i once without the provider text', async (fail, status, message, sent) => {
  const { native, requests } = fixture({ fail, status });
  await expect(review(native)).rejects.toMatchObject({ code: 'MODEL_PROVIDER_FAILED', message });
  expect(requests).toEqual(sent);
});

it.each([
  ['uploadFile', /^Video upload failed \(timed out\)\. Submitted filename comparison-/],
  ['doGenerate', /^Video review failed \(timed out\)\.$/],
  ['deleteFile', /^Video upload deletion was not confirmed\./],
])('gives up on a provider that never answers %s, even if it ignores the abort signal', async (stuck, message) => {
  const { native } = fixture();
  const { provider } = native;
  const never = () => new Promise<never>(() => undefined);
  const hang = <T extends object>(part: T): T => new Proxy(part, { get: (target, key) => key === stuck ? never : Reflect.get(target, key) });
  const limit = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => limit(ms / 300));
  const changed = { files: () => hang(provider.files()), responses: (id: string) => hang(provider.responses(id)), tools: provider.tools };
  await expect(review({ ...native, provider: changed })).rejects.toThrow(message);
  vi.mocked(AbortSignal.timeout).mockRestore();
});

it.each([
  ['prose', { answer: 'I see no defect.' }, 'MODEL_OUTPUT_INVALID', 'Video review: the model returned no complete verdict.'],
  ['a cut-off verdict', { answer: '{"outcome":"def', incomplete: 'max_output_tokens' }, 'MODEL_OUTPUT_INVALID', 'Video review: the model returned no complete verdict.'],
  ['an unknown outcome', { answer: { ...defect, outcome: 'maybe' } }, 'MODEL_OUTPUT_INVALID', 'Video review: the model returned no complete verdict.'],
  ['an empty reply', { answer: '' }, 'MODEL_OUTPUT_INVALID', 'Video review: the model returned no complete verdict.'],
  ['a filtered reply', { answer: '{', incomplete: 'content_filter' }, 'MODEL_REFUSED', 'Video review: the model refused the request.'],
  ['a filtered verdict', { incomplete: 'content_filter' }, 'MODEL_REFUSED', 'Video review: the model refused the request.'],
] as const)('reports %s as a model answer and deletes the upload', async (_, options, code, message) => {
  const { native, requests } = fixture(options);
  await expect(review(native)).rejects.toMatchObject({ code, message });
  expect(requests).toEqual(sequence);
});

it('names a missing API key instead of a clip that was never sent', async () => {
  vi.stubEnv('OPENAI_API_KEY', undefined);
  const request = vi.fn();
  const { native } = fixture();
  await expect(review({ ...native, provider: createOpenAI({ fetch: request }) })).rejects.toMatchObject({
    code: 'MODEL_UNAVAILABLE', message: 'Video upload failed: OPENAI_API_KEY is not set, so no request was sent.',
  });
  expect(request).not.toHaveBeenCalled();
  vi.unstubAllEnvs();
});

it('reports an incomplete review and still attempts cleanup', async () => {
  const { native, requests } = fixture({ incomplete: 'max_output_tokens', deleted: false });
  await expect(review(native)).rejects.toThrow(/^Video review: the model stopped before finishing\. Video upload deletion was not confirmed/);
  expect(requests).toEqual(sequence);
});

it.each([
  ['a lost response', 503, 'Video upload failed.'],
  ['a truncated success', 200, 'Video upload failed (HTTP 200).'],
  ['a server error', 500, 'Video upload failed (HTTP 500).'],
] as const)('identifies a possibly stored upload after %s without asking the model', async (_, status, failure) => {
  const { native, requests, filenames } = fixture({ fail: '/v1/files', status });
  const result = await Promise.allSettled([review(native)]);
  expect(filenames).toEqual([expect.stringMatching(/^comparison-[0-9a-f-]{36}\.mp4$/)]);
  expect(result).toEqual([{ status: 'rejected', reason: expect.objectContaining({ code: 'MODEL_PROVIDER_FAILED', message: `${failure} Submitted filename ${filenames[0]}.` }) }]);
  expect(requests).toEqual(sequence.slice(0, 1));
});

it('identifies each unconfirmed deletion even when the provider renames concurrent uploads alike', async () => {
  const filename = 'private-provider-name.mp4';
  const runs = [
    fixture({ id: 'file-first', filename, deleted: false }),
    fixture({ id: 'file-second', filename, deleteId: 'another-file' }),
    fixture({ fail: '/v1/files/' + fileId }),
  ];
  const results = await Promise.allSettled(runs.map(({ native }) => review(native)));
  expect(new Set(runs.flatMap(run => run.filenames)).size).toBe(runs.length);
  for (const [index, { requests, filenames, id }] of runs.entries()) {
    expect(requests).toEqual(['POST /v1/files', 'POST /v1/responses', 'DELETE /v1/files/' + id]);
    expect(filenames).toEqual([expect.stringMatching(/^comparison-[0-9a-f-]{36}\.mp4$/)]);
    const digest = createHash('sha256').update(id).digest('hex');
    expect(results[index]).toEqual({
      status: 'rejected',
      reason: expect.objectContaining({
        code: 'MODEL_PROVIDER_FAILED',
        message: `Video upload deletion was not confirmed. Submitted filename ${filenames[0]}. File ID SHA-256 ${digest}. The review answered defect from 40 to 120 ms: The right panel vanishes.`,
      }),
    });
  }
});

it('reports both failures if the provider rejects review and does not confirm deletion', async () => {
  const { native, requests } = fixture({ fail: '/v1/responses', deleted: false });
  await expect(review(native)).rejects.toThrow(/^Video review failed \(HTTP 503\)\. Video upload deletion was not confirmed/);
  expect(requests).toEqual(sequence);
});

it('does not contact a provider that cannot delete, selects another model or is not OpenAI', async () => {
  const { native, requests } = fixture();
  const { provider } = native;
  const { deleteFile: _, ...undeletable } = { ...provider.files(), deleteFile: undefined };
  const fails = () => { throw new Error('private provider detail'); };
  for (const [changes, message] of [
    [{ files: () => undeletable }, 'The provider requires file upload and deletion support.'],
    [{ responses: () => provider.responses('gpt-6.2-sol') }, 'The provider selected a different video model.'],
    [{ files: fails }, 'Video review requires the OpenAI provider from @ai-sdk/openai.'],
    [{ tools: {} }, 'Video review requires the OpenAI provider from @ai-sdk/openai.'],
  ] as const) {
    const changed = { files: provider.files, responses: provider.responses, tools: provider.tools, ...changes };
    // @ts-expect-error JavaScript callers can pass another vendor's provider
    await expect(review({ ...native, provider: changed })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message });
  }
  expect(preparePair).not.toHaveBeenCalled();
  expect(requests).toEqual([]);
});

it('refuses blank instructions before any media is prepared', async () => {
  const { native, requests } = fixture();
  for (const fields of [{ prompt: ' ' }, { model: ' ' }]) {
    await expect(review({ ...native, ...fields })).rejects.toThrow('model, prompt');
  }
  expect(preparePair).not.toHaveBeenCalled();
  expect(requests).toEqual([]);
});

it('refuses before preparing media when the optional video adapter is missing', async () => {
  const { native, requests } = fixture();
  vi.doMock('@ai-sdk/openai', () => { throw new Error('private package path'); });
  try {
    await expect(checkVideo(side).toPassVideoReview({ reference: side, duration: 200, native })).rejects.toThrow('No native video support');
    expect(preparePair).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
  } finally {
    vi.doUnmock('@ai-sdk/openai');
  }
});

it('refuses before preparing media when the optional AI SDK cannot upload', async () => {
  const { native, requests } = fixture();
  vi.doMock('@e2e-dev/core/lib/agent/ai-sdk', () => ({ loadAiSdkIfInstalled: async () => ({ generateText: () => undefined, Output: {} }), asSdkLanguageModel: () => undefined, aiSdk: () => undefined }));
  vi.resetModules();
  try {
    const { reviewVideo: fresh } = await import('../../src/expect/video-review.ts');
    await expect(fresh(side, { reference: side, duration: 200, native })).rejects.toThrow('No native video support');
    expect(preparePair).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
  } finally {
    vi.doUnmock('@e2e-dev/core/lib/agent/ai-sdk');
    vi.resetModules();
  }
});
