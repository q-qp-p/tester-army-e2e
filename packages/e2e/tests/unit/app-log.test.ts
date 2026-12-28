import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAgentAppLogReader } from '@e2e-dev/core/lib/agent/app-log';
import type { EngineEvent } from '@e2e-dev/core/lib/engine/index';
import { normalizeNetworkEvent } from '@e2e-dev/core/lib/engine/session-routes';
import type { AppEvent, AppLogEntry } from '@e2e-dev/core/lib/engine/surface';
import { SecretLedger } from '@e2e-dev/core/lib/internal/redact';
import { sessionLedger } from '@e2e-dev/core/lib/run/secrecy';
import { StepRecorder } from '@e2e-dev/core/lib/run/steps';
import { openEngineSession } from '../helpers/engine-session.ts';
import { createFakeEngine } from '../helpers/fake-engine.ts';

const ERROR: AppLogEntry = { source: 'console', level: 'error', text: 'boom' };
const log = (entry: AppLogEntry): AppEvent => ({ kind: 'log', entry });

function elapse(ms: number): void {
  vi.setSystemTime(Date.now() + ms);
}

describe('StepRecorder.recordAppEvent', () => {
  it('keeps a line with the running step, a late one with the last step, and an early one with none', async () => {
    const steps = new StepRecorder('attempt');
    steps.recordAppEvent(log({ source: 'network', level: 'warning', text: 'GET /favicon.ico 404' }), '2026-01-01T00:00:00.000Z');
    await steps.run('app', 'app.open', '/', async () => {
      steps.recordAppEvent(log(ERROR));
    });
    steps.recordAppEvent(log({ source: 'error', level: 'error', text: 'TypeError:   x\n  is undefined' }));
    expect(steps.appLog().map(({ source, level, text, step }) => ({ source, level, text, step }))).toEqual([
      { source: 'network', level: 'warning', text: 'GET /favicon.ico 404', step: undefined },
      { source: 'console', level: 'error', text: 'boom', step: 0 },
      { source: 'error', level: 'error', text: 'TypeError: x is undefined', step: 0 },
    ]);
    expect(steps.all()[0]!.events).toEqual([]);
  });

  it('keeps a line made inside a running step with that step, though a later one started since', async () => {
    const steps = new StepRecorder('attempt');
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const first = steps.run('app', 'app.open', '/', async () => {
      await held;
      steps.recordAppEvent(log(ERROR));
    });
    const second = steps.run('screen', 'screen.tap', 'Save', async () => undefined);
    await second;
    release();
    await first;
    expect(steps.appLog().map((entry) => entry.step)).toEqual([0]);
  });

  it('redacts a line before cutting it to the report bound, and counts errors and info apart against their caps', async () => {
    const steps = new StepRecorder('attempt', { redact: (text) => text.replaceAll('hunter2', '[secret]') });
    await steps.run('app', 'app.open', '/', async () => {
      steps.recordAppEvent(log({ source: 'console', level: 'error', text: `${'x'.repeat(295)}hunter2 and more` }));
      for (let index = 0; index < 300; index += 1) steps.recordAppEvent(log(ERROR));
      for (let index = 0; index < 150; index += 1) steps.recordAppEvent(log({ source: 'console', level: 'info', text: `tick ${index}` }));
    });
    const logged = steps.appLog();
    expect(logged.filter((entry) => entry.level === 'error')).toHaveLength(200);
    expect(logged.filter((entry) => entry.level === 'info')).toHaveLength(100);
    expect(logged[0]!.text).toBe(`${'x'.repeat(295)}[sec…`);
  });

  it('tells where the app went under the running step, and one before the first step under it', async () => {
    const steps = new StepRecorder('attempt');
    steps.recordAppEvent({ kind: 'navigation', line: 'navigated to /login' });
    await steps.run('app', 'app.open', '/', async () => {
      steps.recordAppEvent({ kind: 'navigation', line: 'the app opened a new tab at /help; the test stays on its page' });
    });
    expect(steps.all()[0]!.events.map(({ kind, detail }) => ({ kind, detail }))).toEqual([
      { kind: 'navigation', detail: 'navigated to /login' },
      { kind: 'navigation', detail: 'the app opened a new tab at /help; the test stays on its page' },
    ]);
    expect(steps.appLog()).toEqual([]);
  });

  it('holds no more navigations before the first step than a step takes events', async () => {
    const steps = new StepRecorder('attempt', { maxEventsPerStep: 3 });
    for (let index = 0; index < 10; index += 1) steps.recordAppEvent({ kind: 'navigation', line: `navigated to /${index}` });
    await steps.run('app', 'app.open', '/', async () => undefined);
    expect(steps.all()[0]!.events.map((event) => event.detail)).toEqual(['navigated to /0', 'navigated to /1', 'navigated to /2']);
  });

  it('records 2xx network events only on the step (without bodies), mirrors 4xx/5xx/errors to appLog, and folds consecutive identical calls', async () => {
    const steps = new StepRecorder('attempt');
    steps.recordAppEvent({ kind: 'network', network: { method: 'GET', url: 'http://127.0.0.1:4000/early', status: 200, durationMs: 4 } });
    await steps.run('app', 'app.open', '/', async () => {
      for (let index = 0; index < 4; index += 1) {
        steps.recordAppEvent({
          kind: 'network',
          network: { method: 'GET', url: 'http://127.0.0.1:4000/api/poll', status: 200, durationMs: 10 + index, responseBody: '{"ready":false}' },
        });
      }
      steps.recordAppEvent({
        kind: 'network',
        network: { method: 'POST', url: 'http://127.0.0.1:4000/api/orders', status: 500, durationMs: 42, responseBody: '{"error":"boom"}' },
      });
      steps.recordAppEvent({
        kind: 'network',
        network: { method: 'POST', url: 'http://127.0.0.1:4000/api/orders', status: 500, durationMs: 44, responseBody: '{"error":"other"}' },
      });
      steps.recordAppEvent({
        kind: 'network',
        network: { method: 'GET', url: 'http://127.0.0.1:4000/api/gone', error: 'net::ERR_CONNECTION_REFUSED', durationMs: 2 },
      });
    });
    const events = steps.all()[0]!.events;
    expect(events).toHaveLength(5);
    expect(events[0]!.network).toMatchObject({ method: 'GET', url: 'http://127.0.0.1:4000/early', status: 200 });
    expect(events[1]).toMatchObject({ kind: 'network', count: 4, durationMs: 13, status: 'passed', network: { url: 'http://127.0.0.1:4000/api/poll' } });
    expect(events[1]!.network?.responseBody).toBeUndefined();
    expect(events[2]).toMatchObject({ kind: 'network', count: 1, durationMs: 42, status: 'failed', network: { method: 'POST', status: 500, responseBody: '{"error":"boom"}' } });
    expect(events[3]).toMatchObject({ kind: 'network', count: 1, durationMs: 44, status: 'failed', network: { method: 'POST', status: 500, responseBody: '{"error":"other"}' } });
    expect(events[4]).toMatchObject({ kind: 'network', count: 1, durationMs: 2, status: 'failed', network: { error: 'net::ERR_CONNECTION_REFUSED' } });
    expect(steps.appLog().map(({ source, level, text, step }) => ({ source, level, text, step }))).toEqual([
      { source: 'network', level: 'error', text: 'POST http://127.0.0.1:4000/api/orders 500', step: 0 },
      { source: 'network', level: 'error', text: 'POST http://127.0.0.1:4000/api/orders 500', step: 0 },
      { source: 'network', level: 'error', text: 'GET http://127.0.0.1:4000/api/gone net::ERR_CONNECTION_REFUSED', step: 0 },
    ]);
  });

  it('strips URL userinfo, query, and fragment once and preserves secret-redacted hostnames and bodies before clipping', async () => {
    const steps = new StepRecorder('attempt', { redact: (text) => text.replaceAll('s3cr3t-token', '<secret:tok>') });
    await steps.run('app', 'app.open', '/', async () => {
      steps.recordAppEvent({
        kind: 'network',
        network: {
          method: 'x-s3cr3t-token',
          url: 'https://alice:hunter2@s3cr3t-token.app.test/api/login/s3cr3t-token?token=unregistered-query#private-frag',
          status: 400,
          resourceType: 'fetch-s3cr3t-token',
          contentType: 'application/vnd.s3cr3t-token+json',
          responseBody: `${'a'.repeat(1020)}s3cr3t-token-tail`,
        },
      });
    });
    const net = steps.all()[0]!.events[0]!.network!;
    expect(net.method).toBe('x-<secret:tok>');
    expect(net.url).toBe('https://<secret:tok>.app.test/api/login/<secret:tok>');
    expect(net.resourceType).toBe('fetch-<secret:tok>');
    expect(net.contentType).toBe('application/vnd.<secret:tok>+json');
    expect(net.responseBody).not.toContain('s3cr3t');
    expect(net.responseBody!.startsWith(`${'a'.repeat(1020)}<se`)).toBe(true);
    expect(steps.appLog()[0]!.text).toBe('x-<secret:tok> https://<secret:tok>.app.test/api/login/<secret:tok> 400');
  });

  it('caps per-step network events while allowing errors to evict 2xx entries and enforces the error body budget', async () => {
    const steps = new StepRecorder('attempt');
    await steps.run('app', 'app.open', '/full', async () => {
      for (let index = 0; index < 40; index += 1) {
        steps.recordAppEvent({
          kind: 'network',
          network: { method: 'GET', url: `http://127.0.0.1:4000/api/full/${index}`, status: 200 },
        });
      }
      steps.recordAppEvent({
        kind: 'network',
        network: { method: 'POST', url: 'http://127.0.0.1:4000/api/fail', status: 500, responseBody: '{"error":"preserved"}' },
      });
    });
    const events = steps.all()[0]!.events;
    expect(events).toHaveLength(30);
    expect(events.at(-1)!.network).toMatchObject({ method: 'POST', status: 500, responseBody: '{"error":"preserved"}' });

    for (let stepIndex = 0; stepIndex < 2; stepIndex += 1) {
      await steps.run('app', 'app.open', `/errors-${stepIndex}`, async () => {
        for (let index = 0; index < 20; index += 1) {
          steps.recordAppEvent({
            kind: 'network',
            network: { method: 'POST', url: `http://127.0.0.1:4000/api/err/${stepIndex}/${index}`, status: 500, responseBody: 'x'.repeat(1_024) },
          });
        }
      });
    }
    expect(steps.all()[2]!.events.at(-1)!.network?.responseBody).toBeUndefined();
  });

  it('does not fold network events across an intervening event, preserves early errors past 2xx bursts, and skips quota charges when step events are full', async () => {
    const steps = new StepRecorder('attempt', { maxEventsPerStep: 5 });
    for (let index = 0; index < 70; index += 1) {
      steps.recordAppEvent({ kind: 'network', network: { method: 'GET', url: `http://127.0.0.1:4000/early/${index}`, status: 200 } });
    }
    steps.recordAppEvent({ kind: 'network', network: { method: 'POST', url: 'http://127.0.0.1:4000/early/fail', status: 500 } });
    await steps.run('app', 'app.open', '/', async () => {});
    expect(steps.all()[0]!.events.some((event) => event.network?.url === 'http://127.0.0.1:4000/early/fail')).toBe(true);

    await steps.run('locator', 'locator.tap', 'Pay', async () => {
      steps.recordAppEvent({ kind: 'network', network: { method: 'GET', url: 'http://127.0.0.1:4000/api/cart', status: 200 } });
      steps.recordAppEvent({ kind: 'navigation', line: 'navigated to /done' });
      steps.recordAppEvent({ kind: 'network', network: { method: 'GET', url: 'http://127.0.0.1:4000/api/cart', status: 200 } });
    });
    const step2Network = steps.all()[1]!.events.filter((event) => event.kind === 'network');
    expect(step2Network).toHaveLength(2);
    expect(step2Network.every((event) => event.count === 1)).toBe(true);

    await steps.run('assertion', 'expect.toBeVisible', 'Done', async () => {
      for (let index = 0; index < 5; index += 1) {
        steps.recordEvent({ kind: 'engine', startedAt: new Date().toISOString(), durationMs: 1, status: 'passed', detail: `act ${index}` });
      }
      steps.recordAppEvent({ kind: 'network', network: { method: 'POST', url: 'http://127.0.0.1:4000/dropped', status: 500, responseBody: 'x'.repeat(1024) } });
    });
    expect(steps.all()[2]!.events.every((event) => event.kind === 'engine')).toBe(true);
  });
});

describe('the session app log route', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('holds lines, navigations, and network events until a sink is routed, drops malformed ones, and sends later ones straight through', async () => {
    const fake = createFakeEngine();
    const session = await openEngineSession(fake.engine, { targetName: 'web', traced: true });
    fake.emit(0, { type: 'console', level: 'error', text: 'boom' });
    fake.emit(0, { type: 'navigation', line: 'navigated to /login' });
    fake.emit(0, { type: 'stdout', text: 'not an event' } as unknown as EngineEvent);
    fake.emit(0, { type: 'network', url: '/no-method' } as unknown as EngineEvent);
    fake.emit(0, { type: 'console', level: 'error', text: '   ' });
    fake.emit(0, { type: 'navigation', line: '  ' });
    const heard: string[] = [];
    session.appLog.route((event) => {
      if (event.kind === 'log') heard.push(event.entry.text);
      else if (event.kind === 'navigation') heard.push(`to: ${event.line}`);
      else heard.push(`net: ${event.network.method} ${event.network.url} ${event.network.status ?? event.network.error ?? ''}`.trim());
    });
    fake.emit(0, { type: 'network', method: 'GET', url: '/late', status: 404 });
    expect(heard).toEqual(['boom', 'to: navigated to /login', 'net: GET /late 404']);
  });

  it('keeps network events on the legacy app-log path when untraced and structured when traced', async () => {
    const untracedFake = createFakeEngine();
    const untraced = await openEngineSession(untracedFake.engine, { targetName: 'web', traced: false });
    const untracedHeard: AppEvent[] = [];
    untraced.appLog.route((event) => untracedHeard.push(event));
    untracedFake.emit(0, { type: 'network', method: 'POST', url: '/broken', status: 503 });
    untracedFake.emit(0, { type: 'network', method: 'GET', url: '/gone', error: 'net::ERR_FAILED' });
    expect(untracedHeard).toEqual([
      { kind: 'log', entry: { source: 'network', level: 'error', text: 'POST /broken 503' } },
      { kind: 'log', entry: { source: 'network', level: 'error', text: 'GET /gone net::ERR_FAILED' } },
    ]);

    const fake = createFakeEngine();
    const onEventHeard: EngineEvent[] = [];
    const session = await openEngineSession(fake.engine, {
      targetName: 'web',
      traced: true,
      onEvent: (event) => onEventHeard.push(event),
      redact: (text) => text.replaceAll('topsecret', '<secret:k>'),
    });
    const heard: AppEvent[] = [];
    session.appLog.route((event) => heard.push(event));
    fake.emit(0, { type: 'console', level: 'warning', text: 'deprecated' });
    fake.emit(0, { type: 'pageError', text: 'TypeError: x is undefined' });
    fake.emit(0, { type: 'system', level: 'info', text: 'app moved to the background' });
    fake.emit(0, {
      type: 'network',
      method: 'GET',
      url: '/ok',
      status: 200,
      durationMs: 12,
      startedAt: '2026-01-01T00:00:00Z',
    });
    fake.emit(0, {
      type: 'network',
      method: 'POST-topsecret',
      url: '/broken/topsecret?k=topsecret',
      status: 503,
      resourceType: 'fetch-topsecret',
      contentType: 'application/vnd.topsecret+json',
      startedAt: '2026-01-01T01:00:00+01:00',
      responseBody: '{"err":"topsecret"}',
    });
    fake.emit(0, { type: 'network', method: 'GET', url: '/gone', error: 'net::ERR_FAILED' });
    expect(heard).toEqual([
      { kind: 'log', entry: { source: 'console', level: 'warning', text: 'deprecated' } },
      { kind: 'log', entry: { source: 'error', level: 'error', text: 'TypeError: x is undefined' } },
      { kind: 'log', entry: { source: 'system', level: 'info', text: 'app moved to the background' } },
      { kind: 'network', network: { method: 'GET', url: '/ok', status: 200, durationMs: 12, startedAt: '2026-01-01T00:00:00.000Z' } },
      {
        kind: 'network',
        network: {
          method: 'POST-<secret:k>',
          url: '/broken/<secret:k>',
          status: 503,
          resourceType: 'fetch-<secret:k>',
          contentType: 'application/vnd.<secret:k>+json',
          startedAt: '2026-01-01T00:00:00.000Z',
          responseBody: '{"err":"<secret:k>"}',
        },
      },
      { kind: 'network', network: { method: 'GET', url: '/gone', error: 'net::ERR_FAILED' } },
    ]);
    const heardNet = onEventHeard.find((event) => event.type === 'network' && event.status === 503);
    expect(heardNet).toEqual({
      type: 'network',
      method: 'POST-<secret:k>',
      url: '/broken/<secret:k>?k=<secret:k>',
      status: 503,
      resourceType: 'fetch-<secret:k>',
      contentType: 'application/vnd.<secret:k>+json',
      startedAt: '2026-01-01T01:00:00+01:00',
      responseBody: '{"err":"<secret:k>"}',
    });
  });

  it('holds up to 200 pre-recorder network failures for appLog while capping structured step events at 100 per attempt', async () => {
    const fake = createFakeEngine();
    const session = await openEngineSession(fake.engine, { targetName: 'web', traced: true });
    for (let index = 0; index < 210; index += 1) {
      fake.emit(0, { type: 'network', method: 'GET', url: `http://127.0.0.1:4000/fail/${index}`, status: 500 });
    }
    const steps = new StepRecorder('attempt');
    session.appLog.route((event, at) => steps.recordAppEvent(event, at));
    for (let step = 0; step < 5; step += 1) {
      await steps.run('app', 'app.open', `/${step}`, async () => {
        for (let index = 0; index < 30; index += 1) {
          fake.emit(0, { type: 'network', method: 'GET', url: `http://127.0.0.1:4000/step/${step}/${index}`, status: 500 });
        }
      });
    }
    expect(steps.appLog()).toHaveLength(200);
    expect(steps.appLog().at(-1)?.text).toBe('GET http://127.0.0.1:4000/fail/199 500');
    expect(steps.all().map((step) => step.events.filter((event) => event.kind === 'network').length)).toEqual([30, 30, 30, 10, 0]);
  });

  it('redacts a secret before cutting a console or network line, and keeps the status after a long URL', () => {
    const secret = 'apiKey-Tn5Vb8Hs3Jd6';
    const ledger = new SecretLedger([['key', secret]]);
    const steps = new StepRecorder('attempt', { redact: ledger.redact });
    const straddled = 'x'.repeat(276);
    steps.recordAppEvent(log({ ...ERROR, text: `${straddled} ${secret}` }));
    const url = `https://app.test/${'a'.repeat(240)}.`;
    steps.recordAppEvent({ kind: 'network', network: { method: 'GET', url: `${url}${secret}.${'b'.repeat(200)}`, status: 503, statusText: 'Service Unavailable' } });

    const texts = steps.appLog().map(({ text }) => text);
    expect(texts).toEqual([`${straddled} <secret:key>`, `GET ${url}<secret:key>.… 503 Service Unavailable`]);
    expect(texts[1]).toHaveLength(300);
  });

  it('keeps the HTTP status on a long URL when tracing is off', async () => {
    const fake = createFakeEngine();
    const session = await openEngineSession(fake.engine, { targetName: 'web', traced: false });
    const steps = new StepRecorder('attempt');
    session.appLog.route((event, at) => steps.recordAppEvent(event, at));
    fake.emit(0, { type: 'network', method: 'GET', url: `https://app.test/${'a'.repeat(320)}`, status: 503, statusText: 'Service Unavailable' });
    const [entry] = steps.appLog();
    expect(entry?.text).toMatch(/^GET https:\/\/app\.test\/a+… 503 Service Unavailable$/);
    expect(entry?.text).toHaveLength(300);
  });

  it('leaves trace-only lines out on request, and is full once errors and warnings of either kind reach the cap', () => {
    const steps = new StepRecorder('attempt');
    steps.recordAppEvent(log({ ...ERROR, text: 'from the browser', traceOnly: true }));
    for (let index = 1; index < 199; index += 1) steps.recordAppEvent(log(ERROR));
    expect(steps.appLogFull()).toBe(false);
    steps.recordAppEvent(log(ERROR));
    expect(steps.appLogFull()).toBe(true);
    expect(steps.appLog()).toHaveLength(200);
    expect(steps.appLog()[0]!.text).toBe('from the browser');
    expect(steps.appLog({ excludeTraceOnly: true }).map(({ text }) => text)).toEqual(Array.from({ length: 199 }, () => 'boom'));
  });

  it('keeps the HTTP reason phrase and redacts its secrets in both the app log and onEvent', async () => {
    const fake = createFakeEngine();
    const redact = (text: string) => text.replaceAll('private-token', '[secret]');
    const events: EngineEvent[] = [];
    const session = await openEngineSession(fake.engine, { redact, onEvent: (event) => events.push(event) });
    const steps = new StepRecorder('attempt', { redact });
    session.appLog.route((event, at) => steps.recordAppEvent(event, at));
    fake.emit(0, { type: 'network', method: 'GET', url: '/api', status: 503, statusText: 'Upstream maintenance: private-token' });
    expect(steps.appLog().map((entry) => entry.text)).toEqual(['GET /api 503 Upstream maintenance: [secret]']);
    expect(events).toMatchObject([{ type: 'network', statusText: 'Upstream maintenance: [secret]' }]);
  });

  it('holds each kind within its own quota before a sink is routed, dropping its oldest, so chatter never crowds out an error', async () => {
    const fake = createFakeEngine();
    const session = await openEngineSession(fake.engine, { targetName: 'web' });
    for (let index = 0; index < 600; index += 1) fake.emit(0, { type: 'console', level: 'info', text: `tick ${index}` });
    for (let index = 0; index < 80; index += 1) fake.emit(0, { type: 'navigation', line: `navigated to /${index}` });
    fake.emit(0, { type: 'pageError', text: 'boom' });
    const heard: AppEvent[] = [];
    session.appLog.route((event) => heard.push(event));
    const info = heard.filter((event) => event.kind === 'log' && event.entry.level === 'info');
    expect(info).toHaveLength(500);
    expect(info[0]).toMatchObject({ entry: { text: 'tick 100' } });
    expect(heard.filter((event) => event.kind === 'navigation')).toHaveLength(50);
    expect(heard.at(-1)).toEqual({ kind: 'log', entry: { source: 'error', level: 'error', text: 'boom' } });
  });

  it('tells onEvent a response body only for a traced 4xx/5xx response', async () => {
    const body = '{"accessToken":"unregistered"}';
    const heard = async (traced: boolean): Promise<Record<string, string | undefined>> => {
      const fake = createFakeEngine();
      const events: EngineEvent[] = [];
      await openEngineSession(fake.engine, { traced, onEvent: (event) => events.push(event) });
      fake.emit(0, { type: 'network', method: 'GET', url: '/ok', status: 200, responseBody: body });
      fake.emit(0, { type: 'network', method: 'GET', url: '/moved', status: 302, responseBody: body });
      fake.emit(0, { type: 'network', method: 'GET', url: '/reset', error: 'net::ERR_CONNECTION_RESET', responseBody: body });
      fake.emit(0, { type: 'network', method: 'GET', url: '/broken', status: 500, responseBody: body });
      return Object.fromEntries(events.flatMap((event) => (event.type === 'network' ? [[event.url, event.responseBody]] : [])));
    };
    expect(await heard(true)).toEqual({ '/ok': undefined, '/moved': undefined, '/reset': undefined, '/broken': body });
    expect(await heard(false)).toEqual({ '/ok': undefined, '/moved': undefined, '/reset': undefined, '/broken': undefined });
  });

  it('redacts malformed startedAt on network events forwarded to onEvent', async () => {
    const fake = createFakeEngine();
    const redact = (text: string) => text.replaceAll('top-secret', '[secret]');
    const events: EngineEvent[] = [];
    await openEngineSession(fake.engine, { redact, onEvent: (event) => events.push(event) });
    fake.emit(0, { type: 'network', method: 'GET', url: '/api', status: 500, startedAt: 'bad-top-secret-ts' });
    expect(events).toMatchObject([{ type: 'network', startedAt: 'bad-[secret]-ts' }]);
  });

  it('attributes delayed network events to the step active when the request started', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const steps = new StepRecorder('attempt');
    let requestStartedAt = '';
    await steps.run('locator', 'locator.tap', 'Login', async () => {
      elapse(10);
      requestStartedAt = new Date().toISOString();
      elapse(10);
    });
    await steps.run('assertion', 'expect.toBeVisible', 'Dashboard', async () => {
      elapse(10);
      steps.recordAppEvent({
        kind: 'network',
        network: { method: 'POST', url: 'https://app.test/api/login', status: 503, statusText: 'Service Unavailable', startedAt: requestStartedAt, durationMs: 25 },
      });
    });

    const [tapStep, expectStep] = steps.all();
    expect(tapStep!.events.filter((event) => event.kind === 'network')).toHaveLength(1);
    expect(expectStep!.events.filter((event) => event.kind === 'network')).toHaveLength(0);
    expect(steps.appLog()).toMatchObject([
      { source: 'network', step: tapStep!.index, text: 'POST https://app.test/api/login 503 Service Unavailable' },
    ]);
  });

  it('prefers the enclosing active non-group step over an already-finished sibling step or test.step group', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const steps = new StepRecorder('attempt');
    await steps.run('step', 'test.step', 'Checkout', async () => {
      let releaseOuter!: () => void;
      const outerDone = new Promise<void>((resolve) => { releaseOuter = resolve; });
      const outer = steps.run('locator', 'locator.tap', 'Pay', async () => {
        await outerDone;
      });
      elapse(10);
      await steps.run('screen', 'screen.evaluate', 'read', async () => {
        elapse(10);
      });
      elapse(15);
      const startedAt = new Date().toISOString();
      steps.recordAppEvent({
        kind: 'network',
        network: { method: 'POST', url: 'https://app.test/api/pay', status: 502, startedAt, durationMs: 5 },
      });
      releaseOuter();
      await outer;
    });

    const [groupStep, outerStep, shortStep] = steps.all();
    expect(groupStep!.events.filter((event) => event.kind === 'network')).toHaveLength(0);
    expect(outerStep!.events.filter((event) => event.kind === 'network')).toHaveLength(1);
    expect(shortStep!.events.filter((event) => event.kind === 'network')).toHaveLength(0);
    expect(steps.appLog()).toMatchObject([{ source: 'network', step: outerStep!.index }]);
  });

  it('refunds info count quota when an error evicts an info event on a full step', async () => {
    const steps = new StepRecorder('attempt');
    await steps.run('app', 'app.open', '/fill', async () => {
      for (let i = 0; i < 30; i += 1) {
        steps.recordAppEvent({
          kind: 'network',
          network: { method: 'GET', url: `https://app.test/api/fill/${i}`, status: 200 },
        });
      }
      for (let i = 0; i < 30; i += 1) {
        steps.recordAppEvent({
          kind: 'network',
          network: { method: 'GET', url: `https://app.test/api/err/${i}`, status: 500 },
        });
      }
    });
    for (let stepIdx = 0; stepIdx < 5; stepIdx += 1) {
      await steps.run('app', 'app.open', `/more/${stepIdx}`, async () => {
        for (let i = 0; i < 30; i += 1) {
          steps.recordAppEvent({
            kind: 'network',
            network: { method: 'GET', url: `https://app.test/api/after/${stepIdx}/${i}`, status: 200 },
          });
        }
      });
    }
    const keptInfo = steps
      .all()
      .flatMap((step) => step.events)
      .filter((event) => event.kind === 'network' && event.network?.status === 200);
    expect(keptInfo).toHaveLength(150);
  });
});

describe('normalizeNetworkEvent', () => {
  it('strips URL userinfo/query/fragment and keeps responseBody only on 4xx/5xx statuses', () => {
    expect(
      normalizeNetworkEvent({
        type: 'network',
        method: 'GET',
        url: 'https://user:pass@shop.test/api/ok?token=1#frag',
        status: 200,
        durationMs: 12.6,
        startedAt: '2026-01-01T00:00:00Z',
        responseBody: '{"token":"never"}',
      }),
    ).toEqual({
      method: 'GET',
      url: 'https://shop.test/api/ok',
      status: 200,
      durationMs: 13,
      startedAt: '2026-01-01T00:00:00.000Z',
    });

    expect(
      normalizeNetworkEvent({
        type: 'network',
        method: 'GET',
        url: '//user:pass@<secret:tenant>.shop.test/cb/https://other?secret=1',
        status: 200,
        error: 'net::ERR_CONNECTION_RESET',
        responseBody: '{"token":"never"}',
      }),
    ).toEqual({
      method: 'GET',
      url: '//<secret:tenant>.shop.test/cb/https://other',
      status: 200,
      error: 'net::ERR_CONNECTION_RESET',
    });

    expect(
      normalizeNetworkEvent({
        type: 'network',
        method: 'POST',
        url: 'https://shop.test/api/down',
        error: 'net::ERR_FAILED',
        responseBody: 'unexpected',
      }),
    ).toEqual({
      method: 'POST',
      url: 'https://shop.test/api/down',
      error: 'net::ERR_FAILED',
    });

    expect(
      normalizeNetworkEvent({
        type: 'network',
        method: 'POST',
        url: 'https://shop.test/api/orders',
        status: 422,
        responseBody: '{"error":"invalid"}',
      }),
    ).toEqual({
      method: 'POST',
      url: 'https://shop.test/api/orders',
      status: 422,
      responseBody: '{"error":"invalid"}',
    });
  });
});

describe('the app log an agent step reads', () => {
  async function reading(app: Parameters<typeof createFakeEngine>[0] = {}) {
    const session = await openEngineSession(createFakeEngine(app).engine);
    const allSecrets = new Map();
    const ledger = sessionLedger(session, allSecrets);
    const steps = new StepRecorder('attempt', { redact: ledger.redact });
    const ended = new AbortController();
    const read = createAgentAppLogReader({
      attempt: { testId: 'test', attemptId: 'attempt-1', titlePath: [], index: 0, signal: ended.signal, memory: new Map() },
      steps,
      engine: { session },
      config: { allSecrets },
    } as unknown as Parameters<typeof createAgentAppLogReader>[0]);
    return { read, steps, ended, ledger };
  }

  it('holds the redacted lines that are not trace-only, and is refused once the attempt ended', async () => {
    const { read, steps, ended, ledger } = await reading({ logs: true });
    const secret = 'agentKey-Wq6Lm2Zt8Rc4';
    ledger.register('key', secret);
    steps.recordAppEvent(log({ ...ERROR, text: 'from the browser', traceOnly: true }));
    steps.recordAppEvent(log({ ...ERROR, text: `sent ${secret}` }));
    expect(read()).toMatchObject({ attemptId: 'attempt-1', records: [{ text: 'sent <secret:key>' }], full: false, supported: true });

    for (let index = 2; index < 200; index += 1) steps.recordAppEvent(log(ERROR));
    expect(read().full).toBe(true);

    ended.abort();
    expect(read).toThrow(expect.objectContaining({ code: 'POLICY_DENIED', message: expect.stringContaining('after the attempt ended') }));
  });

  it('answers for a file app, and says when the engine records none', async () => {
    const file = await reading({ app: { url: 'file:///site/index.html' }, logs: true });
    file.steps.recordAppEvent(log({ ...ERROR, text: 'from the page' }));
    expect(file.read()).toMatchObject({ records: [{ text: 'from the page' }], supported: true });
    expect((await reading()).read()).toMatchObject({ records: [], supported: false });
  });
});
