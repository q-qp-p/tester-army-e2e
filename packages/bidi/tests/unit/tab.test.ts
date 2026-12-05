import { describe, expect, it } from 'vitest';
import { BidiConnection, type BidiTransport } from '../../src/protocol/connection.ts';
import { Tab } from '../../src/tab.ts';

/** A transport nothing answers: these tests send no command. */
const silent: BidiTransport = { send: () => undefined, onMessage: () => undefined, onClose: () => undefined, close: () => undefined };

function tab(): Tab {
  return new Tab(new BidiConnection(silent), 'top');
}

describe('Tab.holds', () => {
  it('holds its own context and the frames the browser created inside it', () => {
    const subject = tab();
    subject.addFrame('frame-1');
    expect(subject.holds('top')).toBe(true);
    expect(subject.holds('frame-1')).toBe(true);
    expect(subject.holds('elsewhere')).toBe(false);
  });

  it('holds a frame a read linked, and forgets a destroyed one', () => {
    const subject = tab();
    subject.linkFrame('frame-2', 'top', 'iframe');
    expect(subject.holds('frame-2')).toBe(true);
    subject.addFrame('frame-3');
    subject.dropFrame('frame-3');
    subject.dropFrame('frame-2');
    expect(subject.holds('frame-3')).toBe(false);
    expect(subject.holds('frame-2')).toBe(false);
  });

  it('never takes a node id for a context', () => {
    const subject = tab();
    subject.remember('top', ['42']);
    expect(subject.owns('42')).toBe(true);
    expect(subject.holds('42')).toBe(false);
  });
});

describe('Tab.loaded', () => {
  it('tells a load the app made, at a place', () => {
    const subject = tab();
    expect(subject.loaded('nav-1', 'http://localhost/next')).toBe(true);
    expect(subject.loaded('nav-2', 'about:blank')).toBe(false);
    expect(subject.loaded(null, 'data:text/html,hi')).toBe(false);
  });

  it('leaves a navigation the engine made to its step, even when its load comes after the command answered', async () => {
    const subject = tab();
    await subject.navigating(() => {
      subject.navigationStarted('own');
      expect(subject.loaded(null, 'http://localhost/during')).toBe(false);
      return Promise.resolve();
    });
    expect(subject.loaded('own', 'http://localhost/own')).toBe(false);
    expect(subject.loaded('app', 'http://localhost/app')).toBe(true);
  });
});

describe('Tab.focused', () => {
  /** A tab whose documents hold focus in the iframe `focus` names for each, and that records where each node operation ran. */
  function framed(focus: Readonly<Record<string, string>>): { subject: Tab; ran: string[] } {
    let receive: (message: string) => void = () => undefined;
    const ran: string[] = [];
    const transport: BidiTransport = {
      send: (message) => {
        const { id, params } = JSON.parse(message) as { id: number; params: { target: { context: string }; arguments: { value: string }[] } };
        const { context } = params.target;
        const name = params.arguments[0]?.value;
        const inner = focus[context];
        if (name === 'focused') ran.push(context);
        if (context === 'gone') {
          queueMicrotask(() => receive(JSON.stringify({ type: 'error', id, error: 'no such frame', message: 'Browsing context with id gone not found' })));
          return;
        }
        const result = name !== 'focusedFrame' ? { type: 'string', value: 'true' } : inner === undefined ? { type: 'null' } : { type: 'window', value: { context: inner } };
        queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result: { type: 'success', result, realm: 'r' } })));
      },
      onMessage: (handler) => {
        receive = handler;
      },
      onClose: () => undefined,
      close: () => undefined,
    };
    const subject = new Tab(new BidiConnection(transport), 'top');
    for (const frame of Object.values(focus)) if (frame !== 'elsewhere') subject.addFrame(frame);
    return { subject, ran };
  }

  it('runs in the document of the tab when focus is there', async () => {
    const { subject, ran } = framed({});
    await expect(subject.focused('takesText')).resolves.toBe(true);
    expect(ran).toEqual(['top']);
  });

  it('runs in the frame that holds focus, through the iframes on the way', async () => {
    const { subject, ran } = framed({ top: 'outer', outer: 'inner' });
    await subject.focused('selectAll');
    expect(ran).toEqual(['inner']);
  });

  it('follows no window the browser never reported as a frame of the tab', async () => {
    const { subject, ran } = framed({ top: 'elsewhere' });
    await subject.focused('selectAll');
    expect(ran).toEqual(['top']);
  });

  it('stops following frames at the depth a read enters', async () => {
    const { subject, ran } = framed({ top: 'f1', f1: 'f2', f2: 'f3', f3: 'f4', f4: 'f5' });
    await subject.focused('takesText');
    expect(ran).toEqual(['f4']);
  });

  it('answers that nothing holds focus when the frame that held it went away', async () => {
    const { subject } = framed({ top: 'gone' });
    await expect(subject.focused('takesText')).resolves.toBeNull();
  });

  it('fails when the tab itself is gone', async () => {
    const closed = new Tab(framed({}).subject.connection, 'gone');
    await expect(closed.focused('takesText')).rejects.toMatchObject({ error: 'no such frame' });
  });
});
