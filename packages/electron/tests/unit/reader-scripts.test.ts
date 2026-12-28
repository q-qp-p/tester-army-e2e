import { describe, expect, it } from 'vitest';
import { READER_INIT_SCRIPTS } from '@e2e-dev/dom';
import { Connection, type Transport } from '@e2e-dev/dom/cdp';
import { startWindow } from '../../src/devtools.ts';

interface Sent {
  readonly method: string;
  readonly params: Record<string, unknown>;
  readonly sessionId?: string;
}

function connect(): { readonly connection: Connection; readonly sent: Sent[] } {
  const sent: Sent[] = [];
  const transport: Transport = {
    send: (message) => void sent.push(message as Sent),
    onMessage: () => undefined,
    onClose: () => undefined,
    close: () => undefined,
  };
  return { connection: new Connection(transport), sent };
}

describe('the scripts the reader depends on', () => {
  it('are registered before the held window is let go, with no answer waited for in between', () => {
    const { connection, sent } = connect();
    void startWindow(connection.session('S1'));
    const window = sent.filter(({ sessionId }) => sessionId === 'S1');
    const released = window.findIndex(({ method }) => method === 'Runtime.runIfWaitingForDebugger');
    expect(released).toBeGreaterThan(0);
    const setup = window.slice(0, released);
    expect(setup.map(({ method }) => method)).toEqual(expect.arrayContaining(['Page.enable', 'Runtime.enable', 'Log.enable']));
    expect(setup.filter(({ method }) => method === 'Page.addScriptToEvaluateOnNewDocument').map(({ params }) => params)).toEqual(READER_INIT_SCRIPTS.map((source) => ({ source, runImmediately: true })));
  });
});
