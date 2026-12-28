import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { isAbandonedRejection } from '@e2e-dev/core/lib/internal/abandoned';
import { InfrastructureError, TestError } from '@e2e-dev/core/lib/internal/errors';
import { createAttemptArtifacts } from '../../src/run/artifacts.ts';
import { StepRecorder } from '@e2e-dev/core/lib/run/steps';
import { reportProgress, type StepProgress } from '../../src/run/records.ts';
import { gate } from '../helpers/gate.ts';
import { AttemptGuestSessions, type AttemptGuestOptions } from '../../src/run/guests.ts';

const ROOT = path.resolve('/projects/shop');

function pair(actor = 'reviewer', options: { redact?: (text: string) => string; signal?: AbortSignal } = {}) {
  const told: StepProgress[] = [];
  const test = new StepRecorder('test-attempt', { projectRoot: ROOT, onProgress: reportProgress('test-attempt', 0, (progress) => told.push(progress)), ...(options.redact === undefined ? {} : { redact: options.redact }) });
  const session = test.forContext(actor, options.signal === undefined ? {} : { signal: options.signal });
  return { test, session, told };
}

describe('the steps of a context a test drives beside its own', () => {
  it('records concurrent steps in start order with events from the right context', async () => {
    const { test, session } = pair();
    const event = (detail: string) => ({ kind: 'engine' as const, startedAt: new Date().toISOString(), durationMs: 1, status: 'passed' as const, detail });
    const pending = gate();
    const own = test.run('locator', 'locator.tap', 'Send', async () => { await pending.promise; test.recordEvent(event('own')); });
    const theirs = session.run('locator', 'locator.tap', 'Confirm', async () => { await pending.promise; session.recordEvent(event('theirs')); });
    pending.open();
    await Promise.all([own, theirs]);
    expect(test.all().map((step) => [step.index, step.actor, step.events.map((each) => each.detail)])).toEqual([[0, undefined, ['own']], [1, 'reviewer', ['theirs']]]);
  });

  it('tells reporters of the step once, under the test\'s own identity, with the context\'s name', async () => {
    const { session, told } = pair('guest');
    await session.run('app', 'app.open', '/b', async () => undefined);
    expect(told.map((progress) => [progress.phase, progress.identity])).toEqual([
      ['start', { attemptId: 'test-attempt', attemptIndex: 0, stepId: 'test-attempt:0', stepIndex: 0, actor: 'guest' }],
      ['end', { attemptId: 'test-attempt', attemptIndex: 0, stepId: 'test-attempt:0', stepIndex: 0, actor: 'guest' }],
    ]);
  });

  it('keeps a failed step\'s status and error', async () => {
    const { test, session } = pair();
    await expect(session.run('locator', 'locator.tap', 'Missing', async () => { throw new Error('no such button'); })).rejects.toThrow('no such button');
    expect(test.all()[0]).toMatchObject({ actor: 'reviewer', status: 'failed', error: { message: 'no such button' } });
  });

  it('redacts the prose the context reports with the test\'s own redactor, whatever the context knew', async () => {
    const value = 'known-to-the-test-only-7719';
    const { test, session } = pair('reviewer', { redact: (text) => text.replaceAll(value, '<secret:otp>') });
    await expect(
      session.run('agent', 'agent.act', `the code ${value}`, async () => {
        session.recordEvent({ kind: 'model', startedAt: new Date().toISOString(), durationMs: 1, status: 'passed', detail: `typed ${value}`, reasoning: `I read ${value}` });
        session.attachAgentDetails({
          explanation: `the screen showed ${value}`,
          turns: [{ index: 1, calls: [`type({"text":"${value}"})`], outcome: `typed ${value}` }],
          cache: { mode: 'missed', replayedActions: 0, totalActions: 1, detail: `the screen read ${value}` },
        });
        throw new Error(`the screen read ${value}`);
      }),
    ).rejects.toThrow();
    expect(JSON.stringify(test.all())).not.toContain(value);
    expect(test.all()[0]).toMatchObject({
      label: 'the code <secret:otp>',
      explanation: 'the screen showed <secret:otp>',
      error: { message: 'the screen read <secret:otp>' },
      turns: [{ calls: ['type({"text":"<secret:otp>"})'], outcome: 'typed <secret:otp>' }],
      cache: { detail: 'the screen read <secret:otp>' },
    });
    expect(test.all()[0]!.events[0]).toMatchObject({ detail: 'typed <secret:otp>', reasoning: 'I read <secret:otp>' });
  });

  it('redacts a long label whole, so a value the test alone knows goes past the report\'s cut', async () => {
    const value = 'known-to-the-test-only-7719';
    const { test, session } = pair('reviewer', { redact: (text) => text.replaceAll(value, '<secret:otp>') });
    const long = `${'x'.repeat(8185)}${value}`;
    await session.run('resource', 'request.get', long, async () => {});
    expect(test.all()[0]!.label).toBe(`${'x'.repeat(8185)}<secret:otp>`);
  });

  it('keeps each context\'s history its own: what an agent reads as the steps before its own, and where an event with no running step goes', async () => {
    const { test, session } = pair();
    await test.run('app', 'app.open', '/', async () => undefined);
    await session.run('app', 'app.open', '/other', async () => undefined);
    expect(test.completed().map((step) => step.label)).toEqual(['/']);
    expect(session.completed().map((step) => step.label)).toEqual(['/other']);
    test.recordAppEvent({ kind: 'navigation', line: 'navigated to /done' });
    expect(test.all().map((step) => step.events.length)).toEqual([1, 0]);
    session.recordAppEvent({ kind: 'navigation', line: 'navigated to /other/done' });
    expect(test.all().map((step) => step.events.length)).toEqual([1, 1]);
  });

  it('starts a context made again under a closed one\'s name with no history of the first', async () => {
    const { test, session } = pair('guest');
    await session.run('app', 'app.open', '/first', async () => undefined);
    const again = test.forContext('guest', {});
    await again.run('app', 'app.open', '/second', async () => undefined);
    expect([session, again].map((each) => each.completed().map((step) => step.label))).toEqual([['/first'], ['/second']]);
    expect(test.all().map((step) => [step.index, step.actor, step.label])).toEqual([[0, 'guest', '/first'], [1, 'guest', '/second']]);
  });

  it('attaches a file that lands after its step ended to that step, under the id the step always had', async () => {
    const { test, session } = pair();
    let late = (_id: string): void => undefined;
    await session.run('locator', 'locator.tap', 'Export', async () => { late = session.captureAttachment().attach; });
    await test.run('locator', 'locator.tap', 'Send', async () => undefined);
    await session.run('locator', 'locator.tap', 'Next', async () => undefined);
    late('test-attempt:artifact:0');
    expect(test.all().map((step) => [step.id, step.artifacts])).toEqual([['test-attempt:0', ['test-attempt:artifact:0']], ['test-attempt:1', []], ['test-attempt:2', []]]);
  });

  it('lets a check on any context confirm what every context did before it', async () => {
    const { test, session } = pair();
    await test.run('app', 'app.open', '/', async () => undefined);
    await session.run('agent', 'agent.act', 'post a note', async () => undefined);
    await test.run('locator', 'locator.tap', 'Send', async () => undefined);
    expect(test.lastVerifiedStepIndex).toBe(-1);
    await session.run('assertion', 'expect.toBeVisible', 'note', async () => undefined, { verifies: true });
    expect([test.lastVerifiedStepIndex, session.lastVerifiedStepIndex]).toEqual([3, 3]);
    const action = await test.run('agent', 'agent.act', 'ask the reviewer', async () => {
      const step = test.trackCompletion();
      await session.run('assertion', 'expect.toBeVisible', 'reply', async () => undefined, { verifies: true });
      return step;
    });
    expect(test.lastVerifiedStepIndex).toBe(5);
    expect(action?.firstCheck).toBeGreaterThan(test.lastVerifiedStepIndex);
  });

  it('cuts only its own steps when its context closes', async () => {
    const closed = new AbortController();
    const { test, session } = pair('reviewer', { signal: closed.signal });
    let finish = (): void => undefined;
    const own = test.run('locator', 'locator.waitFor', 'Mine', () => new Promise<void>((resolve) => { finish = resolve; }));
    const theirs = session.run('locator', 'locator.waitFor', 'Theirs', () => new Promise<void>(() => undefined)).catch((error: unknown) => error);
    closed.abort(new TestError('CANCELLED', 'context "reviewer" is closed'));
    expect(await theirs).toMatchObject({ code: 'CANCELLED' });
    expect([test.busy, session.busy]).toEqual([true, false]);
    finish();
    await own;
    expect(test.all().map((step) => [step.label, step.status])).toEqual([['Mine', 'passed'], ['Theirs', 'cancelled']]);
  });

  it('tells a step the attempt ended under as cancelled with what it did so far, and files nothing the context does afterwards', async () => {
    const { test, session, told } = pair();
    const { logs } = session.appLogs.streams({ owner: 'app', steps: session, session: { reportsLogs: true, reportsErrors: true } });
    const seen: string[] = [];
    logs.subscribe((entry) => seen.push(entry.text));
    await new Promise((resolve) => setImmediate(resolve));
    session.appLogs.push({ source: 'console', level: 'info', text: 'before' }, new Date().toISOString());
    let finish = (): void => undefined;
    const running = session.run('locator', 'locator.waitFor', 'Slow', () => {
      session.recordEvent({ kind: 'engine', startedAt: new Date().toISOString(), durationMs: 1, status: 'passed', detail: 'looked once' });
      return new Promise<void>((resolve) => { finish = resolve; });
    });
    session.cutOff();
    session.appLogs.push({ source: 'console', level: 'info', text: 'late' }, new Date().toISOString());
    expect(seen).toEqual(['before']);
    expect(test.all()[0]).toMatchObject({ actor: 'reviewer', status: 'cancelled' });
    expect(test.all()[0]!.events.map((event) => event.detail)).toEqual(['looked once']);
    expect(told.at(-1)).toMatchObject({ phase: 'end', status: 'cancelled' });
    const ends = told.filter((progress) => progress.phase === 'end').length;
    finish();
    await running;
    expect(test.all()[0]!.status).toBe('cancelled');
    await expect(session.run('app', 'app.open', '/late', async () => undefined)).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(test.all()).toHaveLength(1);
    expect(told.filter((progress) => progress.phase === 'end')).toHaveLength(ends);
  });
});

describe('what an attempt offers the contexts a test makes', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'e2e-guests-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  let attempts = 0;

  function attempt(options: Partial<AttemptGuestOptions> = {}) {
    const steps = new StepRecorder('test-attempt', { projectRoot: ROOT });
    attempts += 1;
    const artifacts = createAttemptArtifacts({ artifactsRoot: dir, segments: [`attempt-${attempts}`], attemptId: 'test-attempt', currentStepId: () => steps.currentStepId });
    return { steps, artifacts, guests: new AttemptGuestSessions(steps, artifacts, { keep: undefined, trace: undefined, filePrefix: '', cleanupTimeout: 1_000, ...options }) };
  }
  function session(busy = false) {
    const seen = { closed: 0, abandoned: 0 };
    return {
      seen,
      session: {
        busy: () => busy && seen.closed === 0,
        abandonRunning: () => { seen.abandoned += 1; return undefined; },
        close: async () => { seen.closed += 1; },
      },
    };
  }
  const made = (name: string, key = name) => ({ name, key });
  function context(guests: AttemptGuestSessions, name: string, key = name) {
    const seat = guests.session(made(name, key));
    const steps = seat.report.steps({ redact: (text) => text, signal: seat.signal });
    const { sink: artifacts } = seat.report.output({ id: 'guest', steps });
    seat.take(session().session);
    const write = (relative: string, body: string): string => {
      mkdirSync(path.dirname(path.join(artifacts.dir, relative)), { recursive: true });
      writeFileSync(path.join(artifacts.dir, relative), body);
      return relative;
    };
    return { steps, artifacts, write };
  }

  it('closes each context once', async () => {
    const { guests } = attempt();
    const idle = session();
    const running = session(true);
    guests.session(made('idle')).take(idle.session);
    guests.session(made('running')).take(running.session);

    await guests.quiesce();
    expect([idle.seen.closed, running.seen.closed]).toEqual([0, 1]);

    expect(await guests.settle('passed')).toEqual([]);
    expect([idle.seen.closed, running.seen.closed]).toEqual([1, 1]);
  });

  it('fails the test for an opening the body left in flight, and expects the rejection of the opening it cancels', async () => {
    const { guests } = attempt();
    const opening = guests.session(made('guest'));
    const errors = await guests.abandonRunning();
    expect(errors.map((error) => [error.code, error.message])).toEqual([['STEP_NOT_AWAITED', expect.stringContaining('launch()')]]);
    expect(opening.signal.aborted).toBe(true);
    const cancelled = new Error('opening the e2e session was cancelled');
    opening.failed(cancelled);
    expect(isAbandonedRejection(cancelled)).toBe(true);
  });

  it('cancels an opening still in flight when the body ends, and takes nothing once the attempt settles', async () => {
    const { guests } = attempt();
    const inFlight = guests.session(made('guest'));
    expect(inFlight.signal.aborted).toBe(false);
    await guests.quiesce();
    expect(inFlight.signal.aborted).toBe(true);
    expect(inFlight.take(session().session)).toBe(false);

    const inTeardown = session();
    expect(guests.session(made('teardown')).take(inTeardown.session)).toBe(true);
    await guests.settle('passed');
    expect(inTeardown.seen.closed).toBe(1);
    const late = guests.session(made('late'));
    expect(late.signal.aborted).toBe(true);
    expect(late.take(session().session)).toBe(false);
  });

  it('waits for an opening it cancelled until that has closed what it opened', async () => {
    const { guests } = attempt();
    const seat = guests.session({ name: 'late', key: 'late' });
    let cancel = (_cause: Error): void => undefined;
    seat.wait(new Promise<never>((_resolve, reject) => { cancel = reject; }));
    let settled = false;
    const settling = guests.settle('passed').finally(() => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect([seat.signal.aborted, settled]).toEqual([true, false]);
    cancel(new Error('opening the e2e session was cancelled'));
    expect(await settling).toEqual([]);
  });

  it('gives a cancelled opening the cleanup budget, and names the call that outlasts it', async () => {
    const { guests } = attempt({ cleanupTimeout: 20 });
    const retired: string[] = [];
    const late = guests.session(made('late'), () => retired.push('late'));
    late.wait(new Promise<never>(() => undefined));
    guests.session(made('done'), () => retired.push('done')).wait(Promise.resolve());
    expect((await guests.settle('passed')).map((error) => [error.code, error.message])).toEqual([
      ['CLEANUP_TIMEOUT', 'launch() was cancelled when the test ended, and did not finish closing what it had opened'],
    ]);
    expect(late.pending()).toBe(false);
    expect(retired).toEqual(['late']);
  });

  it('holds a context\'s video until the attempt ends, then keeps it beside the test\'s own under the context\'s key', async () => {
    const { artifacts, guests } = attempt({ keep: 'always', filePrefix: 'member-' });
    const first = context(guests, 'guest');
    const again = context(guests, 'guest', 'guest~2');
    const other = context(guests, 'guest-part2');
    for (const each of [first, again, other]) each.artifacts.register('video', each.write('video/video.webm', 'video'), { startedAt: '2026-01-01T00:00:00.000Z' });
    first.artifacts.register('video', first.write('video/video-part2.webm', 'video'));
    first.artifacts.link('https://videos.test/1', { mediaType: 'video/mp4', startedAt: '2026-01-01T00:00:00.000Z' });
    expect(artifacts.records).toEqual([]);
    expect(await guests.settle('passed')).toEqual([]);
    await artifacts.settle();
    expect(artifacts.records.map((record) => [record.url ?? record.path?.split('/').slice(1).join('/'), record.actor])).toEqual([
      ['video/member-guest.webm', 'guest'],
      ['video/member-guest~2.webm', 'guest'],
      ['video/member-guest-part2.webm', 'guest-part2'],
      ['video/member-guest~part2.webm', 'guest'],
      ['https://videos.test/1', 'guest'],
    ]);
    expect(existsSync(path.join(artifacts.dir, 'contexts'))).toBe(false);
    expect(artifacts.records.filter((record) => record.path !== undefined).every((record) => record.sha256 !== undefined && existsSync(path.join(dir, record.path!)))).toBe(true);
  });

  it('drops a context\'s video the attempt\'s outcome does not keep, and keeps a recording the test asked for by name', async () => {
    const { artifacts, guests } = attempt({ keep: 'on-failure' });
    const guest = context(guests, 'guest');
    guest.artifacts.register('video', guest.write('video/video.webm', 'video'));
    guest.artifacts.link('https://videos.test/1', { mediaType: 'video/mp4', startedAt: '2026-01-01T00:00:00.000Z' });
    guest.artifacts.register('video', guest.write('recordings/001-checkout.webm', 'span'), { recording: true });
    expect(await guests.settle('passed')).toEqual([]);
    await artifacts.settle();
    expect(artifacts.records.map((record) => [record.path?.split('/').slice(1).join('/'), record.actor])).toEqual([['contexts/guest/recordings/001-checkout.webm', 'guest']]);
    expect(existsSync(path.join(guest.artifacts.dir, 'video/video.webm'))).toBe(false);
  });

  it('files a context\'s screenshot once, where the context wrote it, under its name and the step that took it', async () => {
    const { steps, artifacts, guests } = attempt();
    const guest = context(guests, 'guest');
    const again = context(guests, 'guest', 'guest~2');
    await steps.run('app', 'app.open', '/', async () => undefined);
    for (const each of [guest, again]) {
      await each.steps.run('screen', 'screen.screenshot', 'cart', async () => {
        each.steps.attachArtifact(each.artifacts.register('screenshot', each.write('screenshots/001-cart.png', `png of ${each.artifacts.dir}`)));
      });
    }
    expect(await guests.settle('passed')).toEqual([]);
    await artifacts.settle();
    expect(artifacts.records.map((record) => [record.id, record.path?.split('/').slice(1).join('/'), record.actor, record.producer, record.size !== undefined])).toEqual([
      ['test-attempt:artifact:0', 'contexts/guest/screenshots/001-cart.png', 'guest', { kind: 'step', stepId: 'test-attempt:1' }, true],
      ['test-attempt:artifact:1', 'contexts/guest~2/screenshots/001-cart.png', 'guest', { kind: 'step', stepId: 'test-attempt:2' }, true],
    ]);
    expect(artifacts.records[0]!.sha256).not.toBe(artifacts.records[1]!.sha256);
    expect(steps.all().map((step) => step.artifacts)).toEqual([[], ['test-attempt:artifact:0'], ['test-attempt:artifact:1']]);
    expect(() => guest.artifacts.register('screenshot', guest.write('screenshots/002-late.png', 'late'))).toThrow(expect.objectContaining({ code: 'CANCELLED' }));
    expect(artifacts.records).toHaveLength(2);
  });

  it('keeps each failure a close found, with its own code, when the close throws them as one AggregateError', async () => {
    const { guests } = attempt();
    const stuck = new InfrastructureError('CLEANUP_TIMEOUT', 'the browser did not close');
    const lost = new TestError('ACTION_FAILED', 'the video was not written');
    const closing = { ...session().session, close: () => Promise.reject(new AggregateError([stuck, lost], 'closing the session failed')) };
    guests.session(made('guest')).take(closing);
    guests.session(made('other')).take({ ...session().session, close: () => Promise.reject(new Error('the engine crashed')) });
    expect((await guests.settle('passed')).map((error) => [error.code, error.message])).toEqual([
      ['CLEANUP_TIMEOUT', 'the browser did not close'],
      ['ACTION_FAILED', 'the video was not written'],
      ['ERROR', 'the engine crashed'],
    ]);
  });
});
