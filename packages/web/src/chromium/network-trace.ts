
import type { EngineEvent } from '@e2e-dev/core/engine';
import type { Protocol } from 'devtools-protocol';
import type { Session } from '@e2e-dev/dom/cdp';
import { BODY_READ_TIMEOUT_MS, createNetworkTrace, raceTimeout, type BodyRead, type NetworkTrace, type RequestTiming, type ResponseFacts } from '../network-trace.ts';
import { lowercaseNames } from '../protected-app.ts';

interface TracedRequest {
  readonly requestId: string;
  readonly session: Session;
  readonly report: (event: EngineEvent) => void;
  readonly method: string;
  readonly url: string;
  resourceType: string;
  readonly startedAtMs: number;
  readonly startTimestamp: number;
  lastTimestamp: number;
  bodyBytes: number;
  finishedOn?: Session;
}

function timingOf(request: TracedRequest): RequestTiming {
  return {
    startedAt: new Date(request.startedAtMs).toISOString(),
    durationMs: Math.max(0, Math.round((request.lastTimestamp - request.startTimestamp) * 1000)),
  };
}

function startBoundedBodyRead(request: TracedRequest, maxBytes: number, declaredBytes: number | undefined): BodyRead {
  const measured = request.bodyBytes > 0 ? request.bodyBytes : undefined;
  const wireBytes = measured ?? declaredBytes;
  if (wireBytes === undefined || Math.max(measured ?? 0, declaredBytes ?? 0) > maxBytes) {
    return { result: Promise.resolve({ bytes: undefined, wireBytes }), settled: Promise.resolve() };
  }
  const { requestId, session } = request;
  const finishedOn = request.finishedOn ?? session;
  const read = finishedOn.send('Network.getResponseBody', { requestId }).catch((cause: unknown) => {
    if (finishedOn === session) throw cause;
    return session.send('Network.getResponseBody', { requestId });
  });
  const settled = read.then(() => undefined, () => undefined);
  const result = raceTimeout(read, Date.now() + BODY_READ_TIMEOUT_MS).then((body) => {
    if (body === undefined) return { bytes: undefined, wireBytes };
    const bytes = Buffer.from(body.body, body.base64Encoded ? 'base64' : 'utf8');
    if (bytes.byteLength === 0 || bytes.byteLength > maxBytes) return { bytes: undefined, wireBytes };
    return { bytes, wireBytes, ...(body.base64Encoded ? {} : { charset: 'utf-8' }) };
  });
  return { result, settled };
}

export class CdpNetworkTrace {
  private readonly requests = new Map<string, TracedRequest>();
  private readonly trace: NetworkTrace<TracedRequest>;

  constructor(options: { readonly traced: boolean }) {
    this.trace = createNetworkTrace<TracedRequest>((event, request) => request.report(event), options, timingOf);
  }

  watch(session: Session, report: (event: EngineEvent) => void, isLeftOut: () => boolean): () => void {
    const { requests, trace } = this;
    const forget = (requestId: string): TracedRequest | undefined => {
      const request = requests.get(requestId);
      requests.delete(requestId);
      return request;
    };
    const off = [
      session.on('Network.requestWillBeSent', ({ requestId, request, redirectResponse, type, timestamp, initiator }) => {
        const previous = requests.get(requestId);
        if (previous !== undefined) {
          if (redirectResponse === undefined) return;
          previous.lastTimestamp = timestamp;
          trace.response(previous, this.facts(previous, redirectResponse));
          trace.finished(previous);
          requests.delete(requestId);
        }
        if (initiator.type === 'preflight' || isLeftOut()) return;
        requests.set(requestId, {
          requestId,
          session,
          report,
          method: request.method,
          url: request.url,
          resourceType: (type ?? 'Other').toLowerCase(),
          startedAtMs: Date.now(),
          startTimestamp: timestamp,
          lastTimestamp: timestamp,
          bodyBytes: 0,
        });
      }),
      session.on('Network.responseReceived', ({ requestId, response, type, timestamp }) => {
        const request = requests.get(requestId);
        if (request === undefined) return;
        if (isLeftOut()) {
          requests.delete(requestId);
          return;
        }
        request.lastTimestamp = timestamp;
        request.resourceType = type.toLowerCase();
        trace.response(request, this.facts(request, response));
      }),
      session.on('Network.dataReceived', ({ requestId, dataLength }) => {
        const request = requests.get(requestId);
        if (request !== undefined) request.bodyBytes += dataLength;
      }),
      session.on('Network.loadingFinished', ({ requestId, timestamp }) => {
        const request = forget(requestId);
        if (request === undefined) return;
        request.lastTimestamp = timestamp;
        request.finishedOn = session;
        trace.finished(request);
      }),
      session.on('Network.loadingFailed', ({ requestId, errorText, blockedReason, timestamp }) => {
        const request = forget(requestId);
        if (request === undefined) return;
        request.lastTimestamp = timestamp;
        trace.failed(request, errorText || blockedReason || 'failed', { method: request.method, url: request.url, resourceType: request.resourceType });
      }),
      session.onDetach(() => {
        for (const [requestId, request] of requests) {
          if (request.session !== session) continue;
          requests.delete(requestId);
          trace.abandon(request);
        }
      }),
    ];
    return () => {
      for (const remove of off) remove();
    };
  }

  flush(signal: AbortSignal): Promise<void> {
    return this.trace.flush(signal);
  }

  private facts(request: TracedRequest, response: Protocol.Network.Response): ResponseFacts {
    return {
      method: request.method,
      url: response.url,
      status: response.status,
      statusText: response.statusText,
      resourceType: request.resourceType,
      headers: lowercaseNames(response.headers),
      readBody: (maxBytes, declaredBytes) => startBoundedBodyRead(request, maxBytes, declaredBytes),
    };
  }
}
