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
