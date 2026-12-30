
import type { Protocol } from 'devtools-protocol';
import type { Session } from '@e2e-dev/dom/cdp';
import { raceTimeout } from '../network-trace.ts';
import { lowercaseNames } from '../protected-app.ts';
import type { RequestTrackerHub, TrackedResponseSource } from '../request-tracker.ts';
import type { WebRequest } from '../browser.ts';
import { loadFromCache, refetchable, requestView } from './network.ts';
import { statusPhrase } from './status-phrase.ts';

const REDIRECT_BODY = 'Response body is unavailable for redirect responses';
const OUTLIVED_BODY = 'Response body is unavailable for a request that outlived its document';
const NAVIGATION_ABORTED = 'net::ERR_ABORTED';

interface Hop {
  readonly requestId: string;
  readonly session: Session;
  readonly request: WebRequest;
  readonly announcedUrl: string;
  readonly resourceType: Protocol.Network.ResourceType | undefined;
  readonly frameId: string | undefined;
  readonly loaderId: string;
  readonly startTimestamp: number;
  readonly announcedMs: number;
  bodyBytes: number;
  outlived: boolean;
  lateResponse: Protocol.Network.ResponseReceivedExtraInfoEvent | undefined;
  readonly ended: Promise<Session | string>;
  readonly end: (outcome: Session | string) => void;
}

function elapsedMs(hop: Hop, timestamp: number): number {
  return Math.max(0, Math.round((timestamp - hop.startTimestamp) * 1000));
}

async function readBody(hop: Hop, response: Protocol.Network.Response, fulfilled: boolean): Promise<Buffer> {
  const ended = await hop.ended;
  if (typeof ended === 'string') throw new Error(ended);
  const { requestId, session } = hop;
  const body = await ended.send('Network.getResponseBody', { requestId }).catch((cause: unknown) => {
    if (ended === session) throw cause;
    return session.send('Network.getResponseBody', { requestId });
  });
  if (body.body || fulfilled || !refetchable(hop.request, hop.resourceType, response)) return Buffer.from(body.body, body.base64Encoded ? 'base64' : 'utf8');
  return loadFromCache(session, hop.request.url, hop.frameId);
}

export class CdpRequestFeed {
  private readonly hops = new Map<string, Hop>();

  constructor(private readonly hub: RequestTrackerHub) {}

  watch(session: Session, isLeftOut: () => boolean, fulfilledBody: (requestId: string) => Buffer | undefined): void {
    const unwatched = this.hub.addSource(() => this.listen(session, isLeftOut, fulfilledBody));
    session.onDetach(unwatched);
  }

  private listen(session: Session, isLeftOut: () => boolean, fulfilledBody: (requestId: string) => Buffer | undefined): void {
    const { hops, hub } = this;
    const forget = (requestId: string): Hop | undefined => {
      const hop = hops.get(requestId);
      hops.delete(requestId);
      return hop;
    };
    const abandon = (gone: (hop: Hop) => boolean, bodyFailure: string, failure: string): void => {
      for (const [requestId, hop] of Array.from(hops)) {
        if (!gone(hop)) continue;
        hops.delete(requestId);
        hop.end(bodyFailure);
        hub.failed(hop, failure, Math.max(0, Date.now() - hop.announcedMs));
      }
    };
    session.on('Network.requestWillBeSent', ({ requestId, request, redirectResponse, type, timestamp, wallTime, initiator, frameId, loaderId }) => {
      const previous = hops.get(requestId);
      if (previous !== undefined) {
        if (redirectResponse === undefined) return;
        hops.delete(requestId);
        hub.response(previous, this.response(previous, redirectResponse, timestamp));
        previous.end(REDIRECT_BODY);
      }
      if (!hub.active || initiator.type === 'preflight' || /^data:/i.test(request.url) || isLeftOut()) return;
      let end!: Hop['end'];
      const ended = new Promise<Session | string>((resolve) => { end = resolve; });
      const view = requestView(request);
      const hop: Hop = { requestId, session, request: view, announcedUrl: request.url, resourceType: type, frameId, loaderId, startTimestamp: timestamp, announcedMs: Date.now(), bodyBytes: 0, outlived: false, lateResponse: undefined, ended, end };
      hops.set(requestId, hop);
      hub.request(hop, { request: view, resourceType: (type ?? 'Other').toLowerCase(), startedAt: new Date(wallTime * 1000).toISOString() });
    });
    session.on('Network.responseReceived', ({ requestId, response, timestamp }) => {
      const hop = hops.get(requestId);
      if (hop === undefined) return;
      const fulfilled = { bytes: fulfilledBody(requestId) };
      hub.response(hop, this.response(hop, response, timestamp, fulfilled));
      fulfilled.bytes = undefined;
    });
    session.on('Network.dataReceived', ({ requestId, dataLength }) => {
      const hop = hops.get(requestId);
      if (hop !== undefined) hop.bodyBytes += dataLength;
    });
    session.on('Network.loadingFinished', ({ requestId }) => forget(requestId)?.end(session));
    session.on('Network.loadingFailed', ({ requestId, errorText, blockedReason, timestamp }) => {
      const hop = forget(requestId);
      if (hop === undefined) return;
      const failure = errorText || blockedReason || 'failed';
      hop.end(failure);
      hub.failed(hop, failure, elapsedMs(hop, timestamp));
    });
    const settleOutlived = (hop: Hop, { statusCode, headers }: Protocol.Network.ResponseReceivedExtraInfoEvent): void => {
      hops.delete(hop.requestId);
      hop.end(OUTLIVED_BODY);
      hub.response(hop, {
        url: hop.request.url,
        status: statusCode,
        statusText: statusPhrase(statusCode),
        headers: lowercaseNames(headers),
        durationMs: Math.max(0, Date.now() - hop.announcedMs),
        capture: () => Promise.resolve({ failure: OUTLIVED_BODY }),
        read: () => Promise.reject(new Error(OUTLIVED_BODY)),
      });
    };
    session.on('Network.responseReceivedExtraInfo', (event) => {
      const hop = hops.get(event.requestId);
      if (hop?.resourceType !== 'Ping') return;
      if (hop.outlived) settleOutlived(hop, event);
      else hop.lateResponse ??= event;
    });
    session.on('Page.frameNavigated', ({ frame }) => {
      const gone = (hop: Hop): boolean => (hop.frameId === frame.id
        ? hop.loaderId !== frame.loaderId
        : frame.parentId === undefined && hop.session === session);
      for (const hop of Array.from(hops.values())) {
        if (hop.resourceType !== 'Ping' || hop.frameId !== frame.id || !gone(hop)) continue;
        if (hop.lateResponse === undefined) hop.outlived = true;
        else settleOutlived(hop, hop.lateResponse);
      }
      abandon((hop) => !hop.outlived && gone(hop), NAVIGATION_ABORTED, NAVIGATION_ABORTED);
    });
    session.onDetach(() => {
      abandon((hop) => hop.session === session, 'the tab closed before the response body finished', 'the tab closed before the response arrived');
    });
  }

  private response(hop: Hop, response: Protocol.Network.Response, timestamp: number, fulfilled?: { bytes: Buffer | undefined }): TrackedResponseSource {
    const wasFulfilled = fulfilled?.bytes !== undefined;
    const read = (): Promise<Buffer> => readBody(hop, response, wasFulfilled);
    return {
      url: hop.request.url === hop.announcedUrl ? response.url : hop.request.url,
      status: response.status,
      statusText: response.statusText,
      headers: lowercaseNames(response.headers),
      durationMs: elapsedMs(hop, timestamp),
      capture: async (maxBytes, deadlineMs) => {
        const kept = fulfilled?.bytes;
        const ended = await raceTimeout(hop.ended, deadlineMs);
        if (ended === undefined) return {};
        if (typeof ended === 'string') return { failure: ended };
        if (kept !== undefined) return kept.byteLength > maxBytes ? {} : { bytes: kept };
        if (hop.bodyBytes > maxBytes) return {};
        const bytes = await raceTimeout(read(), deadlineMs);
        return bytes === undefined || bytes.byteLength > maxBytes ? {} : { bytes };
      },
      read,
    };
  }
}
