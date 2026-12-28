import { callAborted, EngineError, sleep } from '@e2e-dev/core/engine';
import { CLOSED_SHADOW_ROOTS_KEY, REGISTRY_KEY } from '@e2e-dev/dom';
import type { Protocol } from 'devtools-protocol';
import type { Connection, Session } from '@e2e-dev/dom/cdp';
import type { CdpEndpointResolver } from '../browser-connection.ts';
import { withConnectionBudget, type ConnectionBudget } from '../operation-budget.ts';
import { closedWhileAttaching, isDisconnectedError, isNavigationRaceError } from './errors.ts';
import { connectChromium, type LaunchedChromium } from './launch.ts';
import { withOwnBuiltins } from './own-builtins.ts';
import { addReaderScripts, paintsWithoutWorld, usesIsolatedEngine, WORLD_NAME, type CdpPage } from './page.ts';

const FRAME_RETRY_MS = 10;

export interface CdpTargetIdentity {
  readonly targetId: string;
  readonly browserContextId?: string;
  readonly openerId?: string;
}

export interface CdpPersistentIdentity {
  readonly contextId: string;
  readonly target?: CdpTargetIdentity;
  readonly otherTargetIds?: readonly string[];
}

export interface CdpSessionBinding {
  readonly browser: LaunchedChromium;
  readonly contextId: string;
  readonly targetId?: string;
  readonly identity: CdpPersistentIdentity;
}

export function recoveryFailed(detail: string): EngineError {
  return new EngineError('ENGINE_FAILURE', `CDP recovery failed: ${detail}`, { retryable: false });
}

function trackingLost(): EngineError {
  return recoveryFailed('closed shadow root tracking is unavailable after a document changed while disconnected; locators and secure-field masks need it');
}

function recoverDocument(shadowKey: string, registryKey: string): boolean {
  if (!(Symbol.for(shadowKey) in globalThis)) return false;
  const refs = Reflect.get(globalThis, Symbol.for(registryKey)) as Map<string, WeakRef<Element>> | undefined;
  if (refs === undefined) return true;
  const stamp = Symbol.for('e2e.observation.ref');
  for (const [id, ref] of refs) {
    const element = ref.deref();
    if (element && Reflect.get(element, stamp) === id && !Reflect.deleteProperty(element, stamp)) throw new Error('node id is locked');
  }
  refs.clear();
  return true;
}

async function verifyFrames(connection: Connection, session: Session, isolatedEngine: boolean): Promise<void> {
  const worlds = new Map<string, string>();
  const defaultWorlds = new Set<string>();
  const children: Session[] = [];
  session.on('Target.attachedToTarget', ({ sessionId, targetInfo }) => {
    if (targetInfo.type === 'iframe') children.push(connection.session(sessionId));
  });
  session.on('Runtime.executionContextCreated', ({ context }) => {
    const data = context.auxData as { isDefault?: boolean; frameId?: string } | undefined;
    const matches = isolatedEngine ? context.name === WORLD_NAME : data?.isDefault === true;
    if (matches && data?.frameId !== undefined) worlds.set(data.frameId, context.uniqueId);
    if (data?.isDefault === true && data.frameId !== undefined) defaultWorlds.add(data.frameId);
  });
  await Promise.all([
    session.send('Page.enable'),
    ...addReaderScripts(session, isolatedEngine, true),
    session.send('Runtime.enable'),
    session.send('Target.setAutoAttach', {
      autoAttach: true, flatten: true, waitForDebuggerOnStart: false, filter: [{ type: 'iframe' }],
    }),
  ]);
  const { frameTree } = await session.send('Page.getFrameTree');
  const check = async ({ frame, childFrames }: Protocol.Page.FrameTree): Promise<void> => {
    if (defaultWorlds.has(frame.id) || paintsWithoutWorld({ mainWorldId: undefined, url: frame.url })) {
      const uniqueContextId = worlds.get(frame.id);
      const tracked = uniqueContextId !== undefined && await session.send('Runtime.evaluate', {
        uniqueContextId, expression: withOwnBuiltins(`(${recoverDocument.toString()})(${JSON.stringify(CLOSED_SHADOW_ROOTS_KEY)}, ${JSON.stringify(REGISTRY_KEY)})`),
      });
      if (tracked && tracked.exceptionDetails) throw recoveryFailed('the document could not clear stale node references');
      if (!tracked || tracked.result.value !== true) {
        throw trackingLost();
      }
    }
    await Promise.all((childFrames ?? []).map(check));
  };
  await Promise.all([check(frameTree), ...children.map((child) => verifyFrames(connection, child, isolatedEngine))]);
}

export async function verifyRecoveredPage(page: CdpPage, signal: AbortSignal): Promise<void> {
  const verify = async (frameId: string): Promise<void> => {
    for (;;) {
      if (page.isClosed()) throw closedWhileAttaching();
      const frame = page.frame(frameId);
      if (frame === undefined || (frame.mainWorldId === undefined && !paintsWithoutWorld(frame))) return;
      try {
        const tracked = await page.evaluateEngineWorld<boolean>(frameId, (key: string) => Symbol.for(key) in globalThis, [CLOSED_SHADOW_ROOTS_KEY]);
        if (tracked) return;
      } catch (cause) {
        if (!isNavigationRaceError(cause) && !isDisconnectedError(cause)) throw cause;
        await sleep(FRAME_RETRY_MS, signal);
        continue;
      }
      throw trackingLost();
    }
  };
  await Promise.all(page.frames().map(({ frameId }) => verify(frameId)));
}

export function attachPersistentChromium(
  resolve: CdpEndpointResolver,
  budget: ConnectionBudget,
  previous?: CdpPersistentIdentity,
): Promise<CdpSessionBinding> {
  return withConnectionBudget(budget, 'CDP connection', async (remaining) => {
    const { signal } = remaining();
    const resolved = await resolve(signal);
    const endpoint = typeof resolved === 'string' ? { endpoint: resolved } : resolved;
    if (typeof endpoint?.endpoint !== 'string' || endpoint.endpoint.trim() === '') throw recoveryFailed('the endpoint is empty');
    const browser = await connectChromium(endpoint, remaining());
    const { connection } = browser;
    const { root } = connection;
    const detach = () => connection.close();
    signal.addEventListener('abort', detach, { once: true });
    try {
      if (signal.aborted) throw callAborted(signal, 'CDP connection');
      const { browserContextIds, defaultBrowserContextId: contextId } = await root.send('Target.getBrowserContexts');
      if (browserContextIds.length > 0) throw recoveryFailed('the remote browser must contain only its dedicated default context');
      if (!contextId) throw recoveryFailed('the default context identity is unavailable');
      if (previous !== undefined && contextId !== previous.contextId) throw recoveryFailed('reconnectEndpoint returned a different browser');
      if (previous?.target === undefined) return { browser, contextId, identity: { contextId } };
      const { targetInfos } = await root.send('Target.getTargets');
      const found = targetInfos.find((info) => info.type === 'page' && info.targetId === previous.target?.targetId);
      if (found === undefined) throw recoveryFailed('the original page no longer exists');
      const { targetId, browserContextId, openerId } = found;
      if (browserContextId !== previous.target.browserContextId || (browserContextId !== undefined && browserContextId !== contextId)) {
        throw recoveryFailed('the original page belongs to a different context');
      }
      const owned = new Set([targetId, ...previous.otherTargetIds ?? []]);
      const pages = targetInfos.filter((info) => info.type === 'page' && owned.has(info.targetId));
      const isolatedEngine = usesIsolatedEngine(await root.send('Browser.getVersion').catch(() => ({})));
      const detachedIds = new Set<string>();
      const offDetached = root.on('Target.detachedFromTarget', ({ sessionId }) => detachedIds.add(sessionId));
      await Promise.all(pages.map(async (page) => {
        if (page.browserContextId !== browserContextId) throw recoveryFailed('a page belongs to a different context');
        const gone = (cause: unknown): void => {
          if (connection.isClosed()) throw cause;
          if (page.targetId === targetId) throw recoveryFailed('the original page no longer exists');
        };
        let sessionId: string;
        try {
          ({ sessionId } = await root.send('Target.attachToTarget', { targetId: page.targetId, flatten: true }));
        } catch (cause) {
          if (!isDisconnectedError(cause)) throw cause;
          return gone(cause);
        }
        try {
          await verifyFrames(connection, connection.session(sessionId), isolatedEngine);
        } catch (cause) {
          if (!detachedIds.has(sessionId)) throw cause;
          gone(cause);
        } finally {
          await root.send('Target.detachFromTarget', { sessionId }).catch(() => undefined);
        }
      })).finally(offDetached);
      remaining();
      const target = {
        targetId, ...(browserContextId === undefined ? {} : { browserContextId }), ...(openerId === undefined ? {} : { openerId }),
      };
      return { browser, contextId, targetId, identity: { contextId, target } };
    } catch (cause) {
      await browser.close().catch(() => undefined);
      throw cause;
    } finally {
      signal.removeEventListener('abort', detach);
    }
  });
}
