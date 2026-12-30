import type { Protocol } from 'devtools-protocol';
import type { Connection } from '@e2e-dev/dom/cdp';

type AttachHandler = (event: Protocol.Target.AttachedToTargetEvent) => void;

const routers = new WeakMap<Connection, TargetRouter>();

export function releaseTarget(connection: Connection, sessionId: string, resume = true): void {
  const resumed = resume ? connection.session(sessionId).send('Runtime.runIfWaitingForDebugger').catch(() => undefined) : Promise.resolve();
  void resumed.then(() => connection.root.send('Target.detachFromTarget', { sessionId })).catch(() => undefined);
}

export class TargetRouter {
  private readonly owners = new Map<string, AttachHandler>();
  private readonly background = new Map<Promise<Protocol.Target.CreateTargetResponse>, { contextId: string | undefined; accept: AttachHandler }>();
  private enabled: Promise<void> | undefined;
  private defaultContext: Promise<string | undefined> | undefined;

  private constructor(private readonly connection: Connection) {
    connection.root.on('Target.attachedToTarget', (event) => void this.route(event));
  }

  static of(connection: Connection): TargetRouter {
    let router = routers.get(connection);
    if (router === undefined) {
      router = new TargetRouter(connection);
      routers.set(connection, router);
    }
    return router;
  }

  own(browserContextId: string, handler: AttachHandler): () => void {
    const owner = this.owners.get(browserContextId);
    if (owner !== undefined && owner !== handler) throw new Error('browser context already has an owner');
    this.owners.set(browserContextId, handler);
    return () => {
      if (this.owners.get(browserContextId) === handler) this.owners.delete(browserContextId);
    };
  }

  enable(): Promise<void> {
    this.defaultContext ??= this.connection.root.send('Target.getBrowserContexts').then(({ defaultBrowserContextId }) => defaultBrowserContextId, () => undefined);
    this.enabled ??= this.connection.root.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }).catch((cause: unknown) => {
      this.enabled = undefined;
      throw cause;
    });
    return this.enabled;
  }

  claimBackground(contextId: string | undefined, created: Promise<Protocol.Target.CreateTargetResponse>, accept: AttachHandler): () => void {
    this.background.set(created, { contextId, accept });
    return () => void this.background.delete(created);
  }

  private async route(event: Protocol.Target.AttachedToTargetEvent): Promise<void> {
    const { targetInfo, sessionId } = event;
    this.connection.session(sessionId);
    if (targetInfo.type === 'page') {
      for (const [created, { contextId, accept }] of this.background) {
        if (contextId !== undefined && contextId !== targetInfo.browserContextId) continue;
        if ((await created.catch(() => undefined))?.targetId !== targetInfo.targetId) continue;
        if (this.background.has(created)) accept(event);
        else releaseTarget(this.connection, sessionId);
        return;
      }
    }
    const owner = (targetInfo.type === 'page' || targetInfo.type === 'service_worker' || targetInfo.type === 'shared_worker') && targetInfo.browserContextId !== undefined ? this.owners.get(targetInfo.browserContextId) : undefined;
    if (owner === undefined) {
      releaseTarget(this.connection, sessionId, await this.mayResume(targetInfo.browserContextId));
      return;
    }
    try {
      owner(event);
    } catch {
      releaseTarget(this.connection, sessionId);
    }
  }

  private async mayResume(contextId: string | undefined): Promise<boolean> {
    if (contextId === undefined || this.owners.has(contextId)) return true;
    const defaultContext = await this.defaultContext;
    return defaultContext === undefined || defaultContext === contextId;
  }
}
