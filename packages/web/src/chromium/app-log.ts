import type { Protocol } from 'devtools-protocol';
import type { EngineEvent } from '@e2e-dev/core/engine';
import { consoleText, exceptionEvent, levelOf, locationOf } from '@e2e-dev/dom/cdp';
import { pageLogSize } from '../app-log.ts';
import type { BrowserName } from '../browser-connection.ts';
import type { Session } from './cdp/connection.ts';
import type { CdpNetworkTrace } from './network-trace.ts';
import type { CdpPage } from './page.ts';

interface Screen {
  readonly id: string;
  readonly first: boolean;
}

type Kind = 'pageError' | 'errorOrWarning' | 'infoOrDebug';
type Deliver = (screen: Screen | undefined) => void;
interface Held {
  readonly kind: Kind;
  readonly chars: number;
  readonly deliver: Deliver;
}

export class CdpPageLogTracker {
  private readonly screens = new Map<string, Screen>();
  private readonly held = new Map<string, Held[]>();
  private readonly foreign = new Set<string>();
  private readonly earlier = new Set<string>();
  private readonly lastReported = new Map<string, number>();

  liveEvents(targetId: string, session: Session): (timestamp: number) => boolean {
    const through = this.lastReported.get(targetId) ?? 0;
    let latest = through;
    session.onDetach(() => {
      this.lastReported.set(targetId, Math.max(latest, this.lastReported.get(targetId) ?? 0));
    });
    return (timestamp) => {
      latest = Math.max(latest, timestamp);
      return timestamp > through;
    };
  }

  hold(targetId: string): void {
    if (!this.held.has(targetId) && !this.screens.has(targetId) && !this.foreign.has(targetId)) this.held.set(targetId, []);
  }

  assign(targetId: string, screen: Screen): void {
    this.screens.set(targetId, screen);
    this.release(targetId);
  }

  release(targetId: string): void {
    const entries = this.held.get(targetId);
    this.held.delete(targetId);
    if (entries === undefined || this.isLeftOut(targetId)) return;
    for (const entry of entries) entry.deliver(this.screens.get(targetId));
  }

  markForeign(targetId: string): void {
    this.foreign.add(targetId);
    this.held.delete(targetId);
  }

  markEarlier(targetId: string): void {
    this.earlier.add(targetId);
    this.held.delete(targetId);
  }

  claimEarlier(targetId: string): void {
    this.earlier.delete(targetId);
    this.hold(targetId);
  }

  isLeftOut(targetId: string): boolean {
    return this.foreign.has(targetId) || this.earlier.has(targetId);
  }

  withScreen(targetId: string, kind: Kind, chars: number, deliver: Deliver): void {
    if (this.isLeftOut(targetId)) return;
    const entries = this.held.get(targetId);
    if (entries === undefined) return deliver(this.screens.get(targetId));
    entries.push({ kind, chars, deliver });
    const same = entries.filter((entry) => entry.kind === kind);
    let count = same.length;
    let total = same.reduce((sum, entry) => sum + entry.chars, 0);
    for (const oldest of same) {
      if (count === 1 || (count <= 500 && total <= 1_048_576)) break;
      entries.splice(entries.indexOf(oldest), 1);
      count--;
      total -= oldest.chars;
    }
  }
}

interface LoggedPage {
  readonly browser: BrowserName;
  readonly ownNavigation: (targetId: string) => boolean;
  readonly testPage: () => string | undefined;
  readonly page?: () => CdpPage | undefined;
  readonly popupUrl?: string;
}

function isFailedRequest({ source, text }: Protocol.Log.LogEntry, browser: BrowserName): boolean {
  return source === 'network' && (browser !== 'chromium' || text.startsWith('Failed to load resource:'));
}

export function installCdpAppLog(
  session: Session,
  targetId: string,
  emit: (event: EngineEvent) => void,
  tracker: CdpPageLogTracker,
  logged: LoggedPage,
  network?: CdpNetworkTrace,
): () => void {
  const frames = new Map<string, string>();
  const live = tracker.liveEvents(targetId, session);
  const report = (event: EngineEvent): void => {
    if (tracker.isLeftOut(targetId)) return;
    try {
      emit(event);
    } catch {
    }
  };
  const reportFrom = (event: Extract<EngineEvent, { type: 'console' | 'pageError' }>): void => {
    const { kind, chars } = pageLogSize(event);
    tracker.withScreen(targetId, kind, chars, (screen) => report(
      screen === undefined ? event : { ...event, screenId: screen.id, ...(screen.first ? { firstScreen: true } : {}) },
    ));
  };
  const went = (line: string): void => report({ type: 'navigation', line });
  const noPlace = (url: string) => url === 'about:blank' || url === 'about:srcdoc';
  const opened = (url: string) => went(`the app opened a new tab${noPlace(url) ? '' : ` at ${url}`}`);
  let popup = logged.popupUrl;
  if (popup) opened(popup);
  const navigated = (frameId: string, url: string): void => {
    if (url === '') return;
    const page = logged.page?.();
    const main = frameId === (page?.mainFrame ?? targetId);
    if (main && popup !== undefined) {
      const initial = popup;
      popup = undefined;
      if (initial === '') return opened(url);
      if (initial === url) return;
    }
    if (noPlace(url) || url.startsWith('data:')) return;
    if (!main) {
      const name = page?.frame(frameId)?.name ?? frames.get(frameId);
      went(`frame${name ? ` "${name}"` : ''} loaded ${url}`);
    } else if (!logged.ownNavigation(targetId)) {
      went(`${logged.testPage() === targetId ? '' : 'a background tab '}navigated to ${url}`);
    }
  };
  const release = (args: readonly { objectId?: string }[] | undefined): void => {
    for (const arg of args ?? []) {
      if (arg.objectId !== undefined) void session.send('Runtime.releaseObject', { objectId: arg.objectId }).catch(() => undefined);
    }
  };
  const off = [
    session.on('Runtime.consoleAPICalled', ({ args, type, stackTrace, timestamp }) => {
      release(args);
      if (!live(timestamp)) return;
      const text = consoleText(args);
      if (!text.trim()) return;
      const location = locationOf(stackTrace);
      reportFrom({ type: 'console', text, level: levelOf(type), ...(location === undefined ? {} : { location }) });
    }),
    session.on('Log.entryAdded', ({ entry }) => {
      release(entry.args);
      if (entry.source === 'worker' || isFailedRequest(entry, logged.browser) || !live(entry.timestamp)) return;
      const { text, url, lineNumber } = entry;
      if (!text.trim()) return;
      reportFrom({
        type: 'console',
        text,
        level: entry.level === 'verbose' ? 'debug' : entry.level,
        ...(url ? { location: { url, ...(lineNumber !== undefined && lineNumber >= 0 ? { line: lineNumber + 1 } : {}) } } : {}),
      });
    }),
    session.on('Runtime.exceptionThrown', ({ exceptionDetails, timestamp }) => {
      if (!live(timestamp)) return;
      const { stackTrace, ...details } = exceptionDetails;
      const anonymous = !details.exception && stackTrace?.callFrames.every((frame) => !frame.url);
      reportFrom(exceptionEvent(anonymous ? details : exceptionDetails));
    }),
    session.on('Page.frameNavigated', ({ frame }) => {
      frames.set(frame.id, frame.name ?? '');
      navigated(frame.id, frame.url + (frame.urlFragment ?? ''));
    }),
    session.on('Page.navigatedWithinDocument', ({ frameId, url }) => navigated(frameId, url)),
    session.on('Page.frameDetached', ({ frameId }) => frames.delete(frameId)),
    ...(network === undefined ? [] : [network.watch(session, report, () => tracker.isLeftOut(targetId))]),
  ];
  return () => { for (const remove of off) remove(); };
}
