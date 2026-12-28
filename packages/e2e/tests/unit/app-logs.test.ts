import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defineEngine, type EngineEvent } from '@e2e-dev/core/lib/engine/index';
import type { SessionEvent } from '@e2e-dev/core/lib/engine/session';
import type { AppEvent, AppLogEntry } from '@e2e-dev/core/lib/engine/surface';
import { AppLogStore, type AppLogLine } from '@e2e-dev/core/lib/run/log-stream';
import { uncaughtAppErrorFailure } from '../../src/run/app-errors.ts';
import { StepRecorder } from '@e2e-dev/core/lib/run/steps';
import type { AppError, LogEntry } from '@e2e-dev/core/lib/types';
import { createAttemptArtifacts, writeAppLogFile, type AttemptArtifacts } from '../../src/run/artifacts.ts';
import type { TestWindowContext } from '../../src/types/context.ts';
import { failure } from '../helpers/failure.ts';
import { attemptFixtures } from '../helpers/attempt-fixtures.ts';
import { openEngineSession } from '../helpers/engine-session.ts';
import { createFakeEngine, type FakeEngineBehavior } from '../helpers/fake-engine.ts';

const AT = '2026-01-01T00:00:00.000Z';

async function attempt(behavior: FakeEngineBehavior = {}, options: { readonly redact?: (text: string) => string } = {}) {
  const fake = createFakeEngine({ logs: true, errors: true, ...behavior });
  const { fixtures, steps } = await attemptFixtures(fake.engine, options);
  return {
    fake,
    fixtures,
    steps,
    app: fixtures.app,
    report: (entry: AppLogEntry, at = AT) => steps.recordAppEvent({ kind: 'log', entry }, at),
  };
}

function redactor(known: Set<string>): (text: string) => string {
  return (text) => [...known].reduce((each, secret) => each.replaceAll(secret, '[secret]'), text);
}

function cutParts(field: string): { readonly kept: string; readonly left: number } | undefined {
  const match = /^([\s\S]*)…\[cut: (\d+) more characters\]$/.exec(field);
  return match === null ? undefined : { kept: match[1] ?? '', left: Number(match[2]) };
}

function expectCutFrom(field: string, whole: string, cap: number): void {
  const parts = cutParts(field);
  expect(field.length).toBeLessThanOrEqual(cap);
  expect(parts).toBeDefined();
  expect(whole.startsWith(parts?.kept ?? '\0')).toBe(true);
  expect(parts?.left).toBe(whole.length - (parts?.kept.length ?? 0));
  expect(parts?.kept).not.toMatch(/[\uD800-\uDBFF]$/);
}

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const texts = (entries: readonly LogEntry[]): string[] => entries.map((entry) => entry.text);
const messages = (errors: readonly AppError[]): string[] => errors.map((error) => error.message);

describe('app.logs and app.errors', () => {
  it('return the console entries and errors whole, in the order they arrived, leaving network and system lines to the trace', async () => {
    const { app, report } = await attempt();
    const long = `${'x'.repeat(400)} end`;
    report({ source: 'console', level: 'info', text: long, location: { url: 'https://shop.test/app.js', line: 3, column: 7 } });
    report({ source: 'network', level: 'error', text: 'GET /api 500' });
    report({ source: 'error', level: 'error', text: 'TypeError: x is undefined', error: { name: 'TypeError', message: 'x is undefined', stack: 'TypeError: x is undefined\n    at f (app.js:1:1)' } });
    report({ source: 'system', level: 'warning', text: 'low memory' });
    report({ source: 'error', level: 'error', text: 'Uncaught boom' });
    report({ source: 'console', level: 'warning', text: 'careful' });

    expect(await app.logs.snapshot()).toEqual([
      { at: AT, level: 'info', text: long, location: { url: 'https://shop.test/app.js', line: 3, column: 7 } },
      { at: AT, level: 'warning', text: 'careful' },
    ]);
    expect(await app.errors.snapshot()).toEqual([
      { at: AT, name: 'TypeError', message: 'x is undefined', stack: 'TypeError: x is undefined\n    at f (app.js:1:1)' },
      { at: AT, name: '', message: 'Uncaught boom', stack: '' },
    ]);
  });

  it('cuts each text field to 65,536 characters after redacting it, never inside a character, saying how much it left out', async () => {
    const cap = 65_536;
    const { app, report } = await attempt({}, { redact: (text) => text.replaceAll('hunter2', 'S') });
    const url = `https://shop.test/${'u'.repeat(cap)}`;
    const message = 'm'.repeat(cap + 5);
    const stack = `${'s'.repeat(cap - 30)}😀${'t'.repeat(100)}`;
    report({ source: 'console', level: 'info', text: `hunter2${'x'.repeat(cap)}`, location: { url } });
    report({ source: 'console', level: 'info', text: 'x'.repeat(cap) });
    report({ source: 'error', level: 'error', text: 'Error', error: { name: 'Error', message, stack } });

    const [cut, whole] = await app.logs.snapshot();
    expect(cut?.text.startsWith('S')).toBe(true);
    expectCutFrom(cut?.text ?? '', `S${'x'.repeat(cap)}`, cap);
    expectCutFrom(cut?.location?.url ?? '', url, cap);
    expect(whole?.text).toBe('x'.repeat(cap));
    const [error] = await app.errors.snapshot();
    expect(error?.name).toBe('Error');
    expectCutFrom(error?.message ?? '', message, cap);
    expectCutFrom(error?.stack ?? '', stack, cap);
    expect(cutParts(error?.stack ?? '')?.kept).toBe('s'.repeat(cap - 30));
  });

  it('returns an empty list before entries arrive, returns a fresh array each time, and records each read as a resource step', async () => {
    const { app, report, steps } = await attempt();
    expect(await app.logs.snapshot()).toEqual([]);
    expect(await app.errors.snapshot()).toEqual([]);
    expect(await app.logs.watch().snapshot()).toEqual([]);
    report({ source: 'console', level: 'info', text: 'one' });
    const first = await app.logs.snapshot();
    report({ source: 'console', level: 'info', text: 'two' });
    expect(texts(first)).toEqual(['one']);
    expect(texts(await app.logs.snapshot())).toEqual(['one', 'two']);
    expect(steps.all().map((step) => [step.kind, step.api, step.label, step.status])).toEqual([
      ['resource', 'app.logs.snapshot', '', 'passed'],
      ['resource', 'app.errors.snapshot', '', 'passed'],
      ['resource', 'app.logs.snapshot', '', 'passed'],
      ['resource', 'app.logs.snapshot', '', 'passed'],
      ['resource', 'app.logs.snapshot', '', 'passed'],
    ]);
  });

  it('keeps debug entries out of the trace, and traceOnly entries out of app.logs and app.errors', async () => {
    const { app, report, steps } = await attempt();
    report({ source: 'console', level: 'debug', text: 'tick' });
    report({ source: 'console', level: 'warning', text: '[engine] dialog dismissed', traceOnly: true });
    report({ source: 'error', level: 'error', text: 'engine notice', traceOnly: true });
    report({ source: 'console', level: 'info', text: 'ready' });
    expect((await app.logs.snapshot()).map(({ level, text }) => ({ level, text }))).toEqual([
      { level: 'debug', text: 'tick' },
      { level: 'info', text: 'ready' },
    ]);
    expect(await app.errors.snapshot()).toEqual([]);
    expect(steps.appLog().map(({ source, level, text }) => ({ source, level, text }))).toEqual([
      { source: 'console', level: 'warning', text: '[engine] dialog dismissed' },
      { source: 'error', level: 'error', text: 'engine notice' },
      { source: 'console', level: 'info', text: 'ready' },
    ]);
  });

  it('keeps 500 entries in each of its three buffers, dropping the oldest, so chatter never pushes out an error', async () => {
    const { app, report } = await attempt();
    report({ source: 'error', level: 'error', text: 'first error' });
    report({ source: 'console', level: 'error', text: 'first console error' });
    for (let index = 0; index < 600; index += 1) report({ source: 'console', level: index % 2 === 0 ? 'info' : 'debug', text: `chatter ${index}` });
    for (let index = 0; index < 499; index += 1) report({ source: 'console', level: 'warning', text: `warning ${index}` });
    for (let index = 0; index < 499; index += 1) report({ source: 'error', level: 'error', text: `error ${index}` });

    const logs = await app.logs.snapshot();
    const errors = await app.errors.snapshot();
    expect(logs.filter((entry) => entry.level === 'info' || entry.level === 'debug').map((entry) => entry.text)).toEqual(
      Array.from({ length: 500 }, (_, index) => `chatter ${index + 100}`),
    );
    expect(logs.filter((entry) => entry.level === 'error' || entry.level === 'warning')).toHaveLength(500);
    expect(logs.find((entry) => entry.level === 'error')?.text).toBe('first console error');
    expect(messages(errors)).toHaveLength(500);
    expect(errors[0]?.message).toBe('first error');
    expect(texts(logs)).toEqual([
      'first console error',
      ...Array.from({ length: 500 }, (_, index) => `chatter ${index + 100}`),
      ...Array.from({ length: 499 }, (_, index) => `warning ${index}`),
    ]);

    report({ source: 'console', level: 'error', text: 'one more' });
    const after = (await app.logs.snapshot()).filter((entry) => entry.level === 'error' || entry.level === 'warning');
    expect(after).toHaveLength(500);
    expect(after[0]?.text).toBe('warning 0');
    expect(after.at(-1)?.text).toBe('one more');
  });

  it('refuses unexpected arguments and invalid subscribe options with INVALID_ARGUMENT before replaying', async () => {
    const { app, report } = await attempt();
    report({ source: 'console', level: 'info', text: 'held' });
    const logs = app.logs as unknown as Record<'snapshot' | 'watch', (...args: unknown[]) => unknown>;
    expect(await failure(() => logs.snapshot({ level: 'error' }))).toMatchObject({ code: 'INVALID_ARGUMENT', message: 'app.logs.snapshot() takes no arguments' });
    expect(await failure(() => logs.watch('extra'))).toMatchObject({ code: 'INVALID_ARGUMENT', message: 'app.logs.watch() takes no arguments' });
    expect(await failure(() => app.errors.subscribe('listener' as never))).toMatchObject({ code: 'INVALID_ARGUMENT', message: 'app.errors.subscribe() takes the function to call with each entry' });
    expect(await failure(() => app.logs.subscribe(() => undefined, { once: true } as never))).toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await failure(() => app.logs.subscribe(() => undefined, 'signal' as never))).toMatchObject({ code: 'INVALID_ARGUMENT', message: 'app.logs.subscribe options must be a plain object' });
    const seen: string[] = [];
    expect(await failure(() => app.logs.subscribe((entry) => seen.push(entry.text), { signal: 'x' as never }))).toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: 'app.logs.subscribe() options.signal must be an AbortSignal',
    });
    expect(seen).toEqual([]);
  });
});

describe('an engine that does not declare logs or errors', () => {
  it('refuses unsupported logs or errors with UNSUPPORTED_CAPABILITY on app and window screens while allowing declared ones', async () => {
    const noLogs = await attempt({ logs: false });
    const logsRefusal = { code: 'UNSUPPORTED_CAPABILITY', message: 'app.logs needs an engine that declares logs, and the engine of this target does not' };
    expect(await failure(() => noLogs.app.logs.snapshot())).toMatchObject(logsRefusal);
    expect(await failure(() => noLogs.app.logs.watch())).toMatchObject(logsRefusal);
    expect(await failure(() => noLogs.app.logs.subscribe(() => undefined))).toMatchObject(logsRefusal);
    expect(noLogs.steps.all().map((step) => [step.api, step.status])).toEqual([['app.logs.snapshot', 'failed']]);
    noLogs.report({ source: 'error', level: 'error', text: 'boom' });
    expect(messages(await noLogs.app.errors.snapshot())).toEqual(['boom']);

    const windowedNoErrors = await attempt({ screens: {}, errors: false });
    const { screen } = windowedNoErrors.fixtures.context as TestWindowContext;
    windowedNoErrors.report({ source: 'console', level: 'info', text: 'ready' });
    expect(texts(await windowedNoErrors.app.logs.snapshot())).toEqual(['ready']);
    expect(await failure(() => windowedNoErrors.app.errors.snapshot())).toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: 'app.errors needs an engine that declares errors, and the engine of this target does not',
    });
    expect(await failure(() => screen.errors.watch())).toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
      message: 'screen.errors needs an engine that declares errors, and the engine of this target does not',
    });
  });
});

describe('a window screen', () => {
  async function windowed() {
    const parts = await attempt({ screens: {} });
    const { screens } = parts.fake;
    if (screens === undefined) throw new Error('the fake declares screens');
    return { ...parts, context: parts.fixtures.context as TestWindowContext, windows: screens };
  }

  it('holds the entries of its own screen (first by flag, others by id), records screen steps, and leaves app with all', async () => {
    const { context, windows, report, app, steps } = await windowed();
    report({ source: 'console', level: 'info', text: 'first before any listing', screenId: 'screen-1', firstScreen: true });
    report({ source: 'console', level: 'info', text: 'no screen' });
    const popupId = windows.add('Popup');
    report({ source: 'console', level: 'info', text: 'popup', screenId: popupId });
    report({ source: 'error', level: 'error', text: 'popup failed', screenId: popupId });
    report({ source: 'error', level: 'error', text: 'first failed', screenId: 'screen-1', firstScreen: true });

    expect(texts(await context.screen.logs.snapshot())).toEqual(['first before any listing']);
    expect(messages(await context.screen.errors.snapshot())).toEqual(['first failed']);
    expect(steps.all().map((step) => step.api)).toEqual(['screen.logs.snapshot', 'screen.errors.snapshot']);
    const [popup] = await context.screens({ title: 'Popup' });
    expect(texts((await popup?.logs.snapshot()) ?? [])).toEqual(['popup']);
    expect(messages((await popup?.errors.snapshot()) ?? [])).toEqual(['popup failed']);
    expect(texts(await app.logs.snapshot())).toEqual(['first before any listing', 'no screen', 'popup']);
  });

  it('keeps a closed screen\'s entries, and watches and subscribes on its own screen only', async () => {
    const { context, windows, report } = await windowed();
    const popupId = windows.add('Popup');
    const [popup] = await context.screens({ title: 'Popup' });
    if (popup === undefined) throw new Error('the popup is listed');
    const watched = popup.logs.watch();
    const seen: string[] = [];
    popup.logs.subscribe((entry) => seen.push(entry.text));
    report({ source: 'console', level: 'warning', text: 'popup says', screenId: popupId });
    report({ source: 'console', level: 'warning', text: 'first says', screenId: 'screen-1', firstScreen: true });
    await popup.close();
    expect(await popup.isClosed()).toBe(true);
    expect(texts(await popup.logs.snapshot())).toEqual(['popup says']);
    expect(texts(await watched.snapshot())).toEqual(['popup says']);
    expect(seen).toEqual(['popup says']);
    expect(texts(await context.screen.logs.snapshot())).toEqual(['first says']);
  });

  it('is the only screen with logs: a screen of an engine without screens has none', async () => {
    const { fixtures } = await attempt();
    expect('logs' in fixtures.screen || 'errors' in fixtures.screen).toBe(false);
  });
});

describe('watch', () => {
  it('holds only what arrives after it, isolated by view, nested watch, and kind', async () => {
    const { app, report } = await attempt();
    report({ source: 'console', level: 'info', text: 'before' });
    const watched = app.logs.watch();
    const watchedErrors = app.errors.watch();
    expect(await watched.snapshot()).toEqual([]);
    report({ source: 'console', level: 'error', text: 'middle' });
    const later = watched.watch();
    report({ source: 'console', level: 'info', text: 'after' });
    report({ source: 'error', level: 'error', text: 'boom' });
    expect(texts(await app.logs.snapshot())).toEqual(['before', 'middle', 'after']);
    expect(texts(await watched.snapshot())).toEqual(['middle', 'after']);
    expect(texts(await later.snapshot())).toEqual(['after']);
    expect(messages(await watchedErrors.snapshot())).toEqual(['boom']);
    expect(messages(await app.errors.watch().snapshot())).toEqual([]);
  });
});

describe('subscribe', () => {
  it('replays what a view or watch holds, delivers live entries, and stops on unsubscribe including during replay', async () => {
    const { app, report } = await attempt();
    report({ source: 'console', level: 'info', text: 'one' });
    report({ source: 'console', level: 'info', text: 'two' });
    const seen: string[] = [];
    const unsubscribe = app.logs.subscribe((entry) => seen.push(entry.text));
    const selfStopped: string[] = [];
    const stopDuringReplay = app.logs.subscribe((entry) => {
      selfStopped.push(entry.text);
      stopDuringReplay();
    });
    expect(seen).toEqual([]);
    await settle();
    expect(seen).toEqual(['one', 'two']);
    expect(selfStopped).toEqual(['one']);
    report({ source: 'console', level: 'info', text: 'three' });
    report({ source: 'error', level: 'error', text: 'old error' });
    expect(seen).toEqual(['one', 'two', 'three']);
    unsubscribe();
    unsubscribe();
    report({ source: 'console', level: 'info', text: 'four' });
    expect(seen).toEqual(['one', 'two', 'three']);
    expect(selfStopped).toEqual(['one']);

    const watched = app.errors.watch();
    report({ source: 'error', level: 'error', text: 'new error' });
    const watchedSeen: AppError[] = [];
    watched.subscribe((error) => watchedSeen.push(error));
    await settle();
    report({ source: 'error', level: 'error', text: 'newer error' });
    expect(messages(watchedSeen)).toEqual(['new error', 'newer error']);
  });

  it('delivers once an entry that arrives between subscribe and replay, after held entries', async () => {
    const { app, report } = await attempt();
    report({ source: 'console', level: 'info', text: 'held' });
    const seen: string[] = [];
    app.logs.subscribe((entry) => seen.push(entry.text));
    report({ source: 'console', level: 'info', text: 'before the replay' });
    expect(seen).toEqual([]);
    await settle();
    report({ source: 'console', level: 'info', text: 'live' });
    expect(seen).toEqual(['held', 'before the replay', 'live']);
  });

  it('stops on AbortSignal whether already aborted, aborted during replay, or aborted live', async () => {
    const { app, report } = await attempt();
    report({ source: 'console', level: 'info', text: 'one' });
    report({ source: 'console', level: 'info', text: 'two' });

    const aborted = new AbortController();
    aborted.abort();
    const never: string[] = [];
    const unsubscribe = app.logs.subscribe((entry) => never.push(entry.text), { signal: aborted.signal });
    expect(() => unsubscribe()).not.toThrow();

    const replayController = new AbortController();
    const duringReplay: string[] = [];
    app.logs.subscribe((entry) => {
      duringReplay.push(entry.text);
      replayController.abort();
    }, { signal: replayController.signal });

    const liveController = new AbortController();
    const liveSeen: string[] = [];
    app.logs.subscribe((entry) => liveSeen.push(entry.text), { signal: liveController.signal });
    await settle();
    report({ source: 'console', level: 'info', text: 'live' });
    liveController.abort();
    report({ source: 'console', level: 'info', text: 'too late' });

    expect(never).toEqual([]);
    expect(duringReplay).toEqual(['one']);
    expect(liveSeen).toEqual(['one', 'two', 'live']);
  });

  it('isolates throwing and rejecting listeners so sibling listeners and the process are unaffected', async () => {
    const { app, report } = await attempt();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const seen: string[] = [];
      app.logs.subscribe((entry) => {
        seen.push(`throwing ${entry.text}`);
        throw new Error('listener bug');
      });
      app.logs.subscribe(async (entry) => {
        seen.push(`async ${entry.text}`);
        throw new Error('async listener bug');
      });
      app.logs.subscribe((entry) => seen.push(entry.text));
      await settle();
      expect(() => report({ source: 'console', level: 'info', text: 'one' })).not.toThrow();
      report({ source: 'console', level: 'info', text: 'two' });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(seen).toEqual(['throwing one', 'async one', 'one', 'throwing two', 'async two', 'two']);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('ends with the attempt, which keeps what it held readable', async () => {
    const { app, report, steps } = await attempt();
    const seen: string[] = [];
    app.logs.subscribe((entry) => seen.push(entry.text));
    await settle();
    report({ source: 'console', level: 'info', text: 'during' });
    steps.appLogs.close();
    report({ source: 'console', level: 'info', text: 'after the end' });
    expect(seen).toEqual(['during']);
    expect(texts(await app.logs.snapshot())).toEqual(['during']);
    const late: string[] = [];
    app.logs.subscribe((entry) => late.push(entry.text));
    await settle();
    expect(late).toEqual(['during']);
  });
});

describe('redaction', () => {
  it('redacts every text field of an entry and an error as it arrives, and keeps it so once the secret is taken back', async () => {
    const known = new Set(['hunter2']);
    const { app, report, steps } = await attempt({}, { redact: redactor(known) });
    report({ source: 'console', level: 'info', text: 'token hunter2', location: { url: 'https://shop.test/?t=hunter2', line: 1 } });
    report({ source: 'error', level: 'error', text: 'x', error: { name: 'hunter2Error', message: 'bad hunter2', stack: 'at hunter2 (app.js)' } });

    known.clear();
    expect(await app.logs.snapshot()).toEqual([
      { at: AT, level: 'info', text: 'token [secret]', location: { url: 'https://shop.test/?t=[secret]', line: 1 } },
    ]);
    expect(await app.errors.snapshot()).toEqual([{ at: AT, name: '[secret]Error', message: 'bad [secret]', stack: 'at [secret] (app.js)' }]);
    const replayed: string[] = [];
    app.logs.subscribe((entry) => replayed.push(entry.text));
    app.errors.subscribe((error) => replayed.push(`${error.name} ${error.message}`));
    await settle();
    expect(replayed).toEqual(['token [secret]', '[secret]Error bad [secret]']);
    expect(steps.appLog().map((record) => record.text)).toEqual(['token [secret] (at https://shop.test/?t=[secret]:1)', 'x']);
  });

  it('redacts an entry it delivers live with what the attempt knows by then', async () => {
    const known = new Set<string>();
    const { app, report } = await attempt({}, { redact: redactor(known) });
    const delivered: string[] = [];
    app.logs.subscribe((entry) => delivered.push(entry.text));
    await settle();
    report({ source: 'console', level: 'info', text: 'token hunter2' });
    known.add('hunter2');
    report({ source: 'console', level: 'info', text: 'again hunter2' });
    expect(delivered).toEqual(['token hunter2', 'again [secret]']);
  });

  it('keeps a secret that spans an error\'s name and message redacted', async () => {
    const { app, report } = await attempt({}, { redact: redactor(new Set(['Error: hunt'])) });
    report({ source: 'error', level: 'error', text: 'x', error: { name: 'Error', message: 'hunter2 failed', stack: 'Error: hunter2 failed' } });
    expect(await app.errors.snapshot()).toMatchObject([{ name: '', message: '[secret]er2 failed', stack: '[secret]er2 failed' }]);
  });

  it('tells where a console line came from in the trace\'s app log, its URL redacted, and keeps it apart in app.logs', async () => {
    const { app, report, steps } = await attempt({}, { redact: redactor(new Set(['hunter2'])) });
    report({ source: 'console', level: 'warning', text: 'careful', location: { url: 'https://shop.test/app.js?t=hunter2', line: 12, column: 3 } });
    report({ source: 'console', level: 'info', text: 'no line', location: { url: 'node:internal/main' } });
    report({ source: 'console', level: 'info', text: 'no url', location: { url: '' } });
    expect(steps.appLog().map((record) => record.text)).toEqual([
      'careful (at https://shop.test/app.js?t=[secret]:12)',
      'no line (at node:internal/main)',
      'no url',
    ]);
    expect((await app.logs.snapshot())[0]).toMatchObject({ text: 'careful', location: { url: 'https://shop.test/app.js?t=[secret]', line: 12, column: 3 } });
  });
});

describe('the attempt\'s store', () => {
  it('is shared with a recorder given it, as e2e mcp\'s code on a held test reads the test\'s', () => {
    const test = new StepRecorder('attempt');
    const code = new StepRecorder('attempt', { appLogs: test.appLogs });
    test.recordAppEvent({ kind: 'log', entry: { source: 'console', level: 'info', text: 'from the test' } }, AT);
    expect(code.appLogs).toBe(test.appLogs);
    expect(code.appLog()).toEqual([]);
  });
});

describe('the session seam', () => {
  async function routed(events: readonly unknown[], redact?: (text: string) => string): Promise<{ logged: AppEvent[]; heard: SessionEvent[] }> {
    const fake = createFakeEngine();
    const heard: SessionEvent[] = [];
    const session = await openEngineSession(fake.engine, { onEvent: (event) => heard.push(event), ...(redact === undefined ? {} : { redact }) });
    const logged: AppEvent[] = [];
    session.appLog.route((event) => logged.push(event));
    for (const event of events) fake.emit(0, event as EngineEvent);
    return { logged, heard };
  }

  it('passes the contract\'s fields on to both, and nothing else an engine put on an event', async () => {
    const line = {
      type: 'console', level: 'debug', text: 'tick', screenId: 'tab-2', firstScreen: false,
      location: { url: 'https://shop.test/app.js', line: 1, column: 2, extra: true },
      traceOnly: false, extra: 'dropped',
    };
    const error = { type: 'pageError', text: 'boom', error: { name: 'Error', message: 'boom', stack: '', cause: 'x' }, screenId: 'tab-1', firstScreen: true, traceOnly: true, extra: 'dropped' };
    const { logged, heard } = await routed([line, error]);
    expect(logged).toEqual([
      { kind: 'log', entry: { source: 'console', level: 'debug', text: 'tick', screenId: 'tab-2', location: { url: 'https://shop.test/app.js', line: 1, column: 2 } } },
      { kind: 'log', entry: { source: 'error', level: 'error', text: 'boom', error: { name: 'Error', message: 'boom', stack: '' }, screenId: 'tab-1', firstScreen: true, traceOnly: true } },
    ]);
    expect(heard).toEqual([
      { type: 'console', level: 'debug', text: 'tick', screenId: 'tab-2', location: { url: 'https://shop.test/app.js', line: 1, column: 2 } },
      { type: 'pageError', text: 'boom', error: { name: 'Error', message: 'boom', stack: '' }, screenId: 'tab-1', firstScreen: true, traceOnly: true },
    ]);
  });

  it('synthesizes text for a pageError with no text from its error parts for both routes', async () => {
    const cases = [
      { error: { name: 'TypeError', message: 'x is undefined', stack: 'TypeError: x is undefined\n    at load (app.js:3:1)\n    at app.js:9:2' }, text: 'TypeError: x is undefined at load (app.js:3:1)' },
      { error: { name: '', message: 'plain', stack: '' }, text: 'plain' },
      { error: { name: '', message: '', stack: '' }, text: 'Uncaught error' },
    ];
    const { logged, heard } = await routed(cases.map(({ error }) => ({ type: 'pageError', error })));
    expect(logged).toEqual(cases.map(({ error, text }) => ({ kind: 'log', entry: { source: 'error', level: 'error', text, error } })));
    expect(heard).toEqual(cases.map(({ error, text }) => ({ type: 'pageError', text, error })));
  });

  it('drops malformed console and pageError events whole from both the app log and onEvent', async () => {
    const malformed = [
      { type: 'console', level: 'trace', text: 'ok' },
      { type: 'console', level: 'info', text: '  ' },
      { type: 'console', level: 'info', text: 'ok', traceOnly: 1 },
      { type: 'console', level: 'info', text: 'ok', screenId: '' },
      { type: 'pageError', text: 'boom', screenId: 'first' },
      { type: 'console', level: 'info', text: 'ok', firstScreen: 'yes' },
      { type: 'console', level: 'info', text: 'ok', firstScreen: true },
      { type: 'console', level: 'info', text: 'ok', location: 'app.js:1' },
      { type: 'console', level: 'info', text: 'ok', location: { url: 'app.js', line: 0 } },
      { type: 'console', level: 'info', text: 'ok', location: { url: 'app.js', column: 1.5 } },
      { type: 'console', level: 'info', text: 'ok', location: { line: 1 } },
      { type: 'pageError', text: 'boom hunter2', error: { name: 'Error', message: 'hunter2' } },
      { type: 'pageError', error: 'boom hunter2' },
      { type: 'pageError' },
      { type: 'pageError', text: 7, error: { name: 'Error', message: 'boom', stack: '' } },
    ];
    expect(await routed(malformed, redactor(new Set(['hunter2'])))).toEqual({ logged: [], heard: [] });
  });

  it('never tells onEvent a pageError whose error parts are malformed, so none of their text escapes redaction', async () => {
    const leaked = { type: 'pageError', text: 'boom', error: { name: 'hunter2', message: 'hunter2', stack: 7, extra: 'hunter2' } };
    const { logged, heard } = await routed([leaked, { type: 'pageError', text: 'kept', error: { name: 'Error', message: 'hunter2', stack: '' } }], redactor(new Set(['hunter2'])));
    expect(logged).toEqual([{ kind: 'log', entry: { source: 'error', level: 'error', text: 'kept', error: { name: 'Error', message: '[secret]', stack: '' } } }]);
    expect(heard).toEqual([{ type: 'pageError', text: 'kept', error: { name: 'Error', message: '[secret]', stack: '' } }]);
  });

  it('tells a program its events with every text redacted, the error\'s parts, a secret across its name and message, and the location\'s URL included', async () => {
    const redact = (text: string): string => text.replaceAll('hunter2', '[secret]').replaceAll('Leak: pw', '[secret]');
    const { heard } = await routed([
      { type: 'console', level: 'info', text: 'pw hunter2', location: { url: 'https://shop.test/?k=hunter2', line: 3 } },
      { type: 'pageError', error: { name: 'Error', message: 'bad hunter2', stack: 'Error: bad hunter2\n    at f' } },
      { type: 'pageError', error: { name: 'Leak', message: 'pw ok', stack: '' }, cause: 'hunter2' },
    ], redact);
    expect(heard).toEqual([
      { type: 'console', level: 'info', text: 'pw [secret]', location: { url: 'https://shop.test/?k=[secret]', line: 3 } },
      { type: 'pageError', text: 'Error: bad [secret] at f', error: { name: 'Error', message: 'bad [secret]', stack: 'Error: bad [secret]\n    at f' } },
      { type: 'pageError', text: '[secret] ok', error: { name: '', message: '[secret] ok', stack: '' } },
    ]);
  });

  it('redacts secrets in failed request URLs, whether in the host or spanning path and query', async () => {
    const hostSecret = await routed([{ type: 'network', method: 'GET', url: 'https://hunter2.shop.test/api?x=1', status: 500 }], redactor(new Set(['hunter2'])));
    expect(hostSecret.logged).toEqual([{ kind: 'log', entry: { source: 'network', level: 'error', text: 'GET https://[secret].shop.test/api 500' } }]);
    expect(hostSecret.heard).toEqual([{ type: 'network', method: 'GET', url: 'https://[secret].shop.test/api?x=1', status: 500 }]);

    const fullUrlSecret = await routed(
      [{ type: 'network', method: 'POST', url: 'https://hooks.shop.test/T0/B1?token=x9', status: 404 }],
      redactor(new Set(['https://hooks.shop.test/T0/B1?token=x9'])),
    );
    expect(fullUrlSecret.logged).toEqual([{ kind: 'log', entry: { source: 'network', level: 'warning', text: 'POST [secret] 404' } }]);
  });

  it('buffers each event kind separately before a recorder attaches, so warnings and traceOnly bursts never evict logs or errors', async () => {
    const fake = createFakeEngine({ logs: true, errors: true });
    const session = await openEngineSession(fake.engine);
    for (let index = 0; index < 110; index += 1) fake.emit(0, { type: 'console', level: 'debug', text: `tick ${index}` });
    fake.emit(0, { type: 'console', level: 'info', text: 'ready' });
    for (let index = 0; index < 210; index += 1) fake.emit(0, { type: 'console', level: 'warning', text: `careful ${index}` });
    fake.emit(0, { type: 'pageError', text: 'boom' });
    for (let index = 0; index < 600; index += 1) fake.emit(0, { type: 'console', level: 'info', text: `[engine] note ${index}`, traceOnly: true });

    const { app, steps } = await attempt();
    session.appLog.route((event, at) => steps.recordAppEvent(event, at));
    const logs = await app.logs.snapshot();
    expect(logs.filter((entry) => entry.level === 'debug')).toHaveLength(110);
    expect(logs.filter((entry) => entry.level === 'warning')).toHaveLength(210);
    expect(logs[110]).toMatchObject({ level: 'info', text: 'ready' });
    expect(messages(await app.errors.snapshot())).toEqual(['boom']);
  });

  it('redacts what it holds with the secrets known when it arrived, so a secret a closed session took back stays hidden', async () => {
    const known = new Set(['hunter2']);
    const fake = createFakeEngine({ logs: true, errors: true });
    const session = await openEngineSession(fake.engine, { redact: redactor(known) });
    fake.emit(0, { type: 'console', level: 'info', text: 'token hunter2', location: { url: 'https://shop.test/?t=hunter2' } });
    fake.emit(0, { type: 'pageError', error: { name: 'Error', message: 'bad hunter2', stack: 'Error: bad hunter2' } });
    fake.emit(0, { type: 'network', method: 'GET', url: 'https://shop.test/?t=hunter2', status: 500 });

    known.clear();
    const { app, steps } = await attempt();
    session.appLog.route((event, at) => steps.recordAppEvent(event, at));
    expect(await app.logs.snapshot()).toMatchObject([{ text: 'token [secret]', location: { url: 'https://shop.test/?t=[secret]' } }]);
    expect(await app.errors.snapshot()).toMatchObject([{ name: 'Error', message: 'bad [secret]', stack: 'Error: bad [secret]' }]);
    expect(steps.appLog().map((record) => record.text).join('\n')).not.toContain('hunter2');
  });

  it('cuts each text field of what it holds as app.logs keeps it', async () => {
    const cap = 65_536;
    const text = 'x'.repeat(cap * 2);
    const { logged } = await routed([
      { type: 'console', level: 'info', text, location: { url: `https://shop.test/${text}` } },
      { type: 'pageError', error: { name: text, message: text, stack: text } },
    ]);
    const fields = logged.flatMap((event) => (event.kind === 'log' ? [event.entry.text, event.entry.location?.url ?? '', ...Object.values(event.entry.error ?? {})] : []));
    expect(fields.filter((field) => field !== '')).toHaveLength(6);
    for (const field of fields.filter((each) => each !== '')) expect(field.length).toBeLessThanOrEqual(cap);
  });

  it('holds what arrives while let go with traceOnly as the trace\'s alone, until the next route', async () => {
    const session = await openEngineSession(createFakeEngine().engine);
    const events: AppEvent[] = [];
    const line = (text: string): AppLogEntry => ({ source: 'console', level: 'info', text });
    session.appLog.route(undefined, { traceOnly: true });
    session.appLog.push(line('between members'));
    session.appLog.navigated('navigated to /next');
    session.appLog.route((event) => events.push(event));
    session.appLog.push(line('during'));
    session.appLog.route(undefined);
    session.appLog.push(line('held'));
    session.appLog.route((event) => events.push(event));
    expect(events).toEqual([
      { kind: 'log', entry: { ...line('between members'), traceOnly: true } },
      { kind: 'navigation', line: 'navigated to /next' },
      { kind: 'log', entry: line('during') },
      { kind: 'log', entry: line('held') },
    ]);
  });
});

describe('the engine contract', () => {
  const toy = (flags: Record<string, unknown>) =>
    defineEngine({
      name: 'toy',
      version: '1.0.0',
      platform: 'toy',
      appIdentity: () => 'toy',
      start: async () => ({ launch: async () => ({ ...flags, dispose: async () => undefined }), dispose: async () => undefined }),
    });

  it('refuses a handle whose logs or errors is not a boolean with ENGINE_FAILURE', async () => {
    await expect(openEngineSession(toy({ logs: 'yes' }))).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('declares logs as string, not a boolean') });
    await expect(openEngineSession(toy({ errors: 1 }))).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('declares errors as number, not a boolean') });
    expect((await openEngineSession(toy({ logs: false }))).reportsLogs).toBe(false);
  });
});

describe('the app log file', () => {
  let artifacts: AttemptArtifacts;

  beforeEach(() => {
    artifacts = createAttemptArtifacts({ artifactsRoot: mkdtempSync(path.join(tmpdir(), 'e2e-app-log-')), segments: [], attemptId: 'a' });
  });

  afterEach(async () => {
    await artifacts.settle();
    rmSync(artifacts.dir, { recursive: true, force: true });
  });

  const write = async (name: string, lines: readonly AppLogLine[], registration?: { readonly actor: string }) => {
    await writeAppLogFile(artifacts.sink, name, lines, registration);
    await artifacts.settle();
    return artifacts.records;
  };

  const read = (relative: string): unknown[] =>
    readFileSync(path.join(artifacts.dir, relative), 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line): unknown => JSON.parse(line));

  const line: AppLogLine = { kind: 'log', at: AT, level: 'info', text: 'ours' };

  it('holds the console entries and errors together, oldest first, told by kind, every text field redacted', () => {
    const store = new AppLogStore(redactor(new Set(['hunter2', 'Token: abc'])));
    store.push({ source: 'console', level: 'info', text: 'token hunter2', location: { url: 'https://shop.test/?t=hunter2' } }, AT);
    store.push({ source: 'error', level: 'error', text: 'x', error: { name: 'Token', message: 'abc failed', stack: 'Token: abc failed' } }, AT);
    store.push({ source: 'console', level: 'error', text: 'failed', location: { url: 'https://shop.test/app.js', line: 4 } }, AT);
    store.push({ source: 'network', level: 'error', text: 'GET /api 500' }, AT);

    expect(store.lines()).toEqual([
      { kind: 'log', at: AT, level: 'info', text: 'token [secret]', location: { url: 'https://shop.test/?t=[secret]' } },
      { kind: 'error', at: AT, name: '', message: '[secret] failed', stack: '[secret] failed' },
      { kind: 'log', at: AT, level: 'error', text: 'failed', location: { url: 'https://shop.test/app.js', line: 4 } },
    ]);
  });

  it('writes nothing for no lines, else writes one JSON object per line under logs/ and registers it as a redacted log', async () => {
    expect(await write('default', [])).toEqual([]);
    expect(existsSync(path.join(artifacts.dir, 'logs'))).toBe(false);

    const lines: AppLogLine[] = [
      { kind: 'log', at: AT, level: 'debug', text: 'line one\nline two', location: { url: 'https://shop.test/app.js', line: 3, column: 7 } },
      { kind: 'error', at: AT, name: 'RangeError', message: 'out of range', stack: 'RangeError: out of range\n    at f (app.js:1:1)' },
    ];

    expect(await write('made', lines, { actor: 'made' })).toEqual([
      expect.objectContaining({ kind: 'log', path: 'logs/made.jsonl', mediaType: 'application/x-ndjson', redaction: 'complete', actor: 'made' }),
    ]);
    expect(readFileSync(path.join(artifacts.dir, 'logs/made.jsonl'), 'utf8').split('\n')).toHaveLength(3);
    expect(read('logs/made.jsonl')).toEqual(lines);
  });

  it('keeps a file already at its path, such as one the engine wrote, and takes the next free name', async () => {
    mkdirSync(path.join(artifacts.dir, 'logs'));
    writeFileSync(path.join(artifacts.dir, 'logs/default.jsonl'), 'the engine\'s own\n');
    writeFileSync(path.join(artifacts.dir, 'logs/default~copy2.jsonl'), 'another\n');

    expect(await write('default', [line])).toEqual([expect.objectContaining({ path: 'logs/default~copy3.jsonl' })]);
    expect(read('logs/default~copy3.jsonl')).toEqual([line]);
    expect(readFileSync(path.join(artifacts.dir, 'logs/default.jsonl'), 'utf8')).toBe('the engine\'s own\n');
    expect(readFileSync(path.join(artifacts.dir, 'logs/default~copy2.jsonl'), 'utf8')).toBe('another\n');
  });

  it('fails when the directory cannot be made, writing and registering nothing', async () => {
    writeFileSync(path.join(artifacts.dir, 'logs'), 'a file where the directory goes');

    await expect(write('default', [line])).rejects.toMatchObject({ code: 'EEXIST' });
    expect(artifacts.records).toEqual([]);
    expect(readFileSync(path.join(artifacts.dir, 'logs'), 'utf8')).toBe('a file where the directory goes');
  });
});

describe('the failOnAppError failure', () => {
  it('ignores console errors and traceOnly notices, counts every uncaught error including dropped ones, and quotes the first bounded lines', async () => {
    const { report, steps } = await attempt();
    report({ source: 'console', level: 'error', text: 'logged, not thrown' });
    report({ source: 'error', level: 'error', text: 'engine notice', traceOnly: true });
    expect(uncaughtAppErrorFailure([steps.appLogs])).toBeUndefined();

    report({ source: 'error', level: 'error', text: 'x', error: { name: 'TypeError', message: 'first line\nsecond line', stack: '' } });
    report({ source: 'error', level: 'error', text: 'Uncaught (in promise) no name' });
    report({ source: 'error', level: 'error', text: 'x', error: { name: 'RangeError', message: 'y'.repeat(400), stack: '' } });
    report({ source: 'error', level: 'error', text: 'x', error: { name: 'Error', message: 'fourth', stack: '' } });
    const appError = uncaughtAppErrorFailure([steps.appLogs]);
    expect(appError).toMatchObject({ code: 'APP_ERROR', category: 'test' });
    expect(appError?.message).toBe(
      `the app threw 4 errors nothing caught, and failOnAppError is on: "TypeError: first line"; "Uncaught (in promise) no name"; "RangeError: ${'y'.repeat(228)}..."; and 1 more. Read them with app.errors of the context that threw them, or set failOnAppError: false on a test that expects them`,
    );

    const many = await attempt();
    for (let index = 0; index < 501; index += 1) many.report({ source: 'error', level: 'error', text: `error ${index}` });
    expect(uncaughtAppErrorFailure([many.steps.appLogs])?.message).toMatch(/^the app threw 501 errors nothing caught, and failOnAppError is on: "error 0"; "error 1"; "error 2"; and 498 more\./);
  });

  it('reads every context of the test, oldest error first', async () => {
    const own = await attempt();
    const made = await attempt();
    made.report({ source: 'error', level: 'error', text: 'made first' }, '2026-01-01T00:00:01.000Z');
    own.report({ source: 'error', level: 'error', text: 'own second' }, '2026-01-01T00:00:02.000Z');
    expect(uncaughtAppErrorFailure([own.steps.appLogs, made.steps.appLogs])?.message).toMatch(/^the app threw 2 errors nothing caught, and failOnAppError is on: "made first"; "own second"\./);
  });

  it('quotes a failure with its secrets redacted, one that spans the name and message too', async () => {
    const { report, steps } = await attempt({}, { redact: redactor(new Set(['hunter2', 'Token: abc'])) });
    report({ source: 'error', level: 'error', text: 'x', error: { name: 'Error', message: 'hunter2 failed', stack: 'Error: hunter2 failed' } });
    report({ source: 'error', level: 'error', text: 'x', error: { name: 'Token', message: 'abc: def', stack: '' } });

    expect(uncaughtAppErrorFailure([steps.appLogs])?.message).toMatch(/^the app threw 2 errors nothing caught, and failOnAppError is on: "Error: \[secret\] failed"; "\[secret\]: def"\./);
  });
});
