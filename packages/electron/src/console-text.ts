import type { Protocol } from 'devtools-protocol';
import type { Session } from './cdp/connection.ts';

export function releaseArguments(session: Session, args: readonly Protocol.Runtime.RemoteObject[] | undefined): void {
  for (const arg of args ?? []) {
    if (arg.objectId !== undefined) void session.send('Runtime.releaseObject', { objectId: arg.objectId }).catch(() => undefined);
  }
}
