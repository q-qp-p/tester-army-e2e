import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineEvent } from '@e2e-dev/core/engine';
import type { Session } from '@e2e-dev/dom/cdp';
import { CdpNetworkTrace } from '../../src/chromium/network-trace.ts';

type NetworkEvent = Extract<EngineEvent, { type: 'network' }>;

function fakeSession(body: (requestId: string) => Promise<{ body: string; base64Encoded: boolean }>) {
  const listeners = new Map<string, Set<(params: unknown) => void>>();
  const detachHandlers = new Set<() => void>();
  const reads: string[] = [];
  const session = {
    on(event: string, handler: (params: unknown) => void) {
      const set = listeners.get(event) ?? new Set();
      listeners.set(event, set);
      set.add(handler);
      return () => void set.delete(handler);
    },
    onDetach(handler: () => void) {
      detachHandlers.add(handler);
      return () => void detachHandlers.delete(handler);
    },
    send(method: string, params: { requestId: string }) {
      if (method !== 'Network.getResponseBody') return Promise.reject(new Error(`unexpected ${method}`));
      reads.push(params.requestId);
      return body(params.requestId);
    },
  };
  return {
    session: session as unknown as Session,
    reads,
    emit(event: string, params: unknown) {
      for (const handler of listeners.get(event) ?? []) handler(params);
    },
    detach() {
      for (const handler of detachHandlers) handler();
    },
  };
}

const sent = (requestId: string, url: string, timestamp: number, extra: Record<string, unknown> = {}) => ({
  requestId, request: { url, method: 'GET', headers: {} }, type: 'Fetch', timestamp, wallTime: timestamp, initiator: { type: 'script' }, ...extra,
});
const received = (requestId: string, url: string, status: number, headers: Record<string, string>, timestamp: number) => ({
  requestId, type: 'Fetch', timestamp, response: { url, status, statusText: '', headers },
});

const failed = (requestId: string, errorText: string, timestamp: number) => ({ requestId, type: 'Fetch', timestamp, errorText });
const finished = (requestId: string, timestamp: number) => ({ requestId, timestamp, encodedDataLength: 0 });
const json = (length: number) => ({ 'content-type': 'application/json', 'content-length': String(length) });
const text = (body: string) => ({ body, base64Encoded: false });

function tracedTab(body: Parameters<typeof fakeSession>[0] = () => Promise.reject(new Error('no body was expected'))) {
  const trace = new CdpNetworkTrace({ traced: true });
  const events: NetworkEvent[] = [];
  const tab = fakeSession(body);
  trace.watch(tab.session, (event) => {
    if (event.type === 'network') events.push(event);
  }, () => false);
  const respond = (id: string, status: number, headers: Record<string, string>, type = 'Fetch', statusText = ''): void => {
    const url = `https://app.test/api/${id}`;
    const response = received(id, url, status, headers, 1.01);
    tab.emit('Network.requestWillBeSent', sent(id, url, 1, { type }));
    tab.emit('Network.responseReceived', { ...response, type, response: { ...response.response, statusText } });
  };
  const flush = () => trace.flush(new AbortController().signal);
  return { ...tab, events, respond, flush };
}

describe('CdpNetworkTrace', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('emits exactly one failed event, with the status it had, when a transfer resets after its headers', async () => {
    const tab = tracedTab();
    tab.respond('late-reset', 200, json(500));
    tab.respond('503-reset', 503, json(42), 'Fetch', 'Service Unavailable');
    expect(tab.events).toEqual([]);
    for (const id of ['late-reset', '503-reset']) tab.emit('Network.loadingFailed', failed(id, 'net::ERR_CONNECTION_RESET', 1.31));
    await tab.flush();

    expect(tab.events).toEqual([
      expect.objectContaining({ url: 'https://app.test/api/late-reset', status: 200, error: 'net::ERR_CONNECTION_RESET', durationMs: 310 }),
      expect.objectContaining({ url: 'https://app.test/api/503-reset', status: 503, statusText: 'Service Unavailable', error: 'net::ERR_CONNECTION_RESET', responseBytes: 42 }),
    ]);
  });

  it('stops admitting new body reads while it drains', async () => {
    let answer!: (body: { body: string; base64Encoded: boolean }) => void;
    const tab = tracedTab(() => new Promise((resolve) => { answer = resolve; }));
    tab.respond('in-flight', 500, json(14));
    tab.emit('Network.loadingFinished', finished('in-flight', 1.02));
    const flushing = tab.flush();
    tab.respond('during-flush', 500, json(12));
    tab.emit('Network.loadingFinished', finished('during-flush', 1.03));
    answer(text('{"err":"busy"}'));
    await flushing;

    expect(tab.reads).toEqual(['in-flight']);
    expect(tab.events[0]).toMatchObject({ url: 'https://app.test/api/in-flight', status: 500, responseBody: '{"err":"busy"}' });
  });

  it('reports a stream or attachment at its headers and a transport failure after, ignoring cancellation', () => {
    const tab = tracedTab();
    tab.respond('events', 200, { 'content-type': 'text/event-stream' }, 'EventSource');
    expect(tab.events).toEqual([expect.objectContaining({ url: 'https://app.test/api/events', status: 200 })]);
    tab.emit('Network.loadingFailed', failed('events', 'net::ERR_INCOMPLETE_CHUNKED_ENCODING', 1.12));
    expect(tab.events[1]).toMatchObject({ url: 'https://app.test/api/events', error: 'net::ERR_INCOMPLETE_CHUNKED_ENCODING', durationMs: 120 });

    tab.respond('export.csv', 200, { 'content-disposition': 'attachment; filename="export.csv"' });
    tab.emit('Network.loadingFailed', failed('export.csv', 'net::ERR_ABORTED', 1.2));
    expect(tab.events.slice(2)).toEqual([expect.objectContaining({ url: 'https://app.test/api/export.csv', status: 200 })]);
  });

  it('drains open held responses during flush() without duplicating a later finish', async () => {
    const tab = tracedTab();
    tab.respond('stalled-503', 503, json(64));
    expect(tab.events).toEqual([]);
    await tab.flush();
    tab.emit('Network.loadingFinished', finished('stalled-503', 1.5));
    await tab.flush();

    expect(tab.events).toEqual([expect.objectContaining({ url: 'https://app.test/api/stalled-503', status: 503, responseBytes: 64, durationMs: 10 })]);
    expect(tab.events[0]!.responseBody).toBeUndefined();
  });

  it('reports a held 4xx/5xx status-only once its transfer stays open 500 ms, without duplicating a later finish', async () => {
    vi.useFakeTimers();
    const tab = tracedTab(async () => text('{"error":"late"}'));
    tab.respond('stalled-502', 502, { 'content-type': 'application/json' });
    await vi.advanceTimersByTimeAsync(499);
    expect(tab.events).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(tab.events).toEqual([expect.objectContaining({ url: 'https://app.test/api/stalled-502', status: 502 })]);
    expect(tab.events[0]!.responseBody).toBeUndefined();

    tab.emit('Network.loadingFinished', finished('stalled-502', 2));
    await vi.runAllTimersAsync();
    expect(tab.events).toHaveLength(1);
  });

  it('preserves a queued attachment or stream status row when the request fails while another body read is in flight', async () => {
    let answer!: (body: { body: string; base64Encoded: boolean }) => void;
    const tab = tracedTab(() => new Promise((resolve) => { answer = resolve; }));
    tab.respond('slow', 500, json(14));
    tab.emit('Network.loadingFinished', finished('slow', 1.02));
    tab.respond('failing-export.csv', 503, { 'content-disposition': 'attachment; filename="failing-export.csv"' });
    tab.emit('Network.loadingFailed', failed('failing-export.csv', 'net::ERR_ABORTED', 1.03));
    tab.respond('live', 200, { 'content-type': 'text/event-stream' }, 'EventSource');
    tab.emit('Network.loadingFailed', failed('live', 'net::ERR_INCOMPLETE_CHUNKED_ENCODING', 1.04));
    answer(text('{"err":"slow"}'));
    await tab.flush();

    expect(tab.events).toEqual([
      expect.objectContaining({ url: 'https://app.test/api/slow', status: 500, responseBody: '{"err":"slow"}' }),
      expect.objectContaining({ url: 'https://app.test/api/failing-export.csv', status: 503 }),
      expect.objectContaining({ url: 'https://app.test/api/live', status: 200 }),
      expect.objectContaining({ url: 'https://app.test/api/live', error: 'net::ERR_INCOMPLETE_CHUNKED_ENCODING', durationMs: 40 }),
    ]);
    expect(tab.events.some((event) => event.error === 'net::ERR_ABORTED')).toBe(false);
  });

  it('never reads 2xx or compressed 5xx bodies, and holds the eight read slots until timed-out reads settle', async () => {
    vi.useFakeTimers();
    const answers: (() => void)[] = [];
    const tab = tracedTab((requestId) => requestId.startsWith('stuck-')
      ? new Promise((resolve) => { answers.push(() => resolve(text('{"late":true}'))); })
      : Promise.resolve(text(`{"err":"${requestId}"}`)));
    const fail = (id: string): void => {
      tab.respond(id, 500, json(15));
      tab.emit('Network.loadingFinished', finished(id, 1.02));
    };
    tab.respond('session', 200, json(36));
    tab.emit('Network.loadingFinished', finished('session', 1.02));
    tab.respond('gzip', 500, { ...json(29), 'content-encoding': 'gzip' });
    tab.emit('Network.loadingFinished', finished('gzip', 1.02));
    expect(tab.reads).toEqual([]);

    const stuck = Array.from({ length: 8 }, (_, index) => `stuck-${index}`);
    for (const id of stuck) fail(id);
    await vi.advanceTimersByTimeAsync(300);
    expect(tab.events.map((event) => event.url.split('/').at(-1))).toEqual(['session', 'gzip', ...stuck]);
    expect(tab.events.every((event) => event.responseBody === undefined)).toBe(true);

    fail('ninth');
    answers[0]!();
    await vi.advanceTimersByTimeAsync(10);
    fail('tenth');
    await tab.flush();
    expect(tab.reads).toEqual([...stuck, 'tenth']);
    expect(tab.events.slice(10)).toEqual([
      expect.not.objectContaining({ responseBody: expect.anything() }),
      expect.objectContaining({ url: 'https://app.test/api/tenth', responseBody: '{"err":"tenth"}' }),
    ]);
    for (const answer of answers.slice(1)) answer();
  });

  it('reads a body from the session that finished the request, falls back to the one that started it, and degrades to metadata when both reject', async () => {
    const trace = new CdpNetworkTrace({ traced: true });
    const events: NetworkEvent[] = [];
    const report = (event: EngineEvent) => {
      if (event.type === 'network') events.push(event);
    };
    const parent = fakeSession(async (requestId) => {
      if (requestId === 'gone') throw new Error('No resource with given identifier found');
      return { body: Buffer.from('{"error":"parent"}').toString('base64'), base64Encoded: true };
    });
    const child = fakeSession(() => Promise.reject(new Error('session detached')));
    trace.watch(parent.session, report, () => false);
    trace.watch(child.session, report, () => false);

    parent.emit('Network.requestWillBeSent', sent('moved', 'https://app.test/frame', 1, { type: 'Document' }));
    child.emit('Network.requestWillBeSent', sent('moved', 'https://app.test/frame', 1.001, { type: 'Document' }));
    parent.emit('Network.responseReceived', { ...received('moved', 'https://app.test/frame', 502, { 'Content-Type': 'application/json' }, 1.02), type: 'Document' });
    child.emit('Network.dataReceived', { requestId: 'moved', dataLength: 18, encodedDataLength: 18, timestamp: 1.03 });
    child.emit('Network.loadingFinished', { requestId: 'moved', timestamp: 1.04, encodedDataLength: 18 });

    parent.emit('Network.requestWillBeSent', sent('gone', 'https://app.test/api/gone', 2));
    parent.emit('Network.responseReceived', received('gone', 'https://app.test/api/gone', 500, { 'content-type': 'text/plain', 'content-length': '5' }, 2.01));
    parent.emit('Network.loadingFinished', { requestId: 'gone', timestamp: 2.02, encodedDataLength: 5 });
    await trace.flush(new AbortController().signal);

    expect(child.reads).toEqual(['moved']);
    expect(parent.reads.toSorted()).toEqual(['gone', 'moved']);
    expect(events).toEqual([
      expect.objectContaining({ url: 'https://app.test/frame', status: 502, resourceType: 'document', contentType: 'application/json', responseBody: '{"error":"parent"}', responseBytes: 18, durationMs: 40 }),
      expect.objectContaining({ url: 'https://app.test/api/gone', status: 500, contentType: 'text/plain', responseBytes: 5, durationMs: 20 }),
    ]);
    expect(events[1]!.responseBody).toBeUndefined();
    expect(events[1]!.error).toBeUndefined();
  });

  it('never reads a body that received more than the cap, whatever Content-Length declared', async () => {
    const trace = new CdpNetworkTrace({ traced: true });
    const events: NetworkEvent[] = [];
    const tab = fakeSession(async () => ({ body: 'x'.repeat(71_000), base64Encoded: false }));
    trace.watch(tab.session, (event) => {
      if (event.type === 'network') events.push(event);
    }, () => false);

    tab.emit('Network.requestWillBeSent', sent('big', 'https://app.test/api/big', 1));
    tab.emit('Network.responseReceived', received('big', 'https://app.test/api/big', 500, { 'content-type': 'text/plain', 'content-length': '4' }, 1.01));
    tab.emit('Network.dataReceived', { requestId: 'big', dataLength: 71_000, encodedDataLength: 71_000, timestamp: 1.02 });
    tab.emit('Network.loadingFinished', { requestId: 'big', timestamp: 1.03, encodedDataLength: 71_000 });
    await trace.flush(new AbortController().signal);

    expect(tab.reads).toEqual([]);
    expect(events).toEqual([expect.objectContaining({ url: 'https://app.test/api/big', status: 500, responseBytes: 71_000 })]);
    expect(events[0]!.responseBody).toBeUndefined();
  });

  it('never tracks a left-out tab and reports a held response once when its session detaches mid-transfer', async () => {
    const trace = new CdpNetworkTrace({ traced: true });
    const events: NetworkEvent[] = [];
    const report = (event: EngineEvent) => {
      if (event.type === 'network') events.push(event);
    };
    const foreign = fakeSession(async () => ({ body: 'secret', base64Encoded: false }));
    const own = fakeSession(async () => ({ body: 'unused', base64Encoded: false }));
    trace.watch(foreign.session, report, () => true);
    trace.watch(own.session, report, () => false);

    foreign.emit('Network.requestWillBeSent', sent('f', 'https://other.test/api', 1));
    foreign.emit('Network.responseReceived', received('f', 'https://other.test/api', 500, { 'content-type': 'text/plain' }, 1.01));
    foreign.emit('Network.dataReceived', { requestId: 'f', dataLength: 6, encodedDataLength: 6, timestamp: 1.02 });
    foreign.emit('Network.loadingFinished', { requestId: 'f', timestamp: 1.02, encodedDataLength: 6 });

    own.emit('Network.requestWillBeSent', sent('open', 'https://app.test/api/stream', 2));
    own.emit('Network.responseReceived', received('open', 'https://app.test/api/stream', 503, { 'content-type': 'application/json', 'content-length': '50' }, 2.05));
    own.detach();
    own.emit('Network.loadingFinished', { requestId: 'open', timestamp: 3, encodedDataLength: 50 });
    await trace.flush(new AbortController().signal);

    expect(foreign.reads).toEqual([]);
    expect(own.reads).toEqual([]);
    expect(events).toEqual([expect.objectContaining({ url: 'https://app.test/api/stream', status: 503, responseBytes: 50, durationMs: 50 })]);
    expect(events[0]!.responseBody).toBeUndefined();
  });
});
