import { appendFileSync, existsSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { SemanticNode } from '@e2e-dev/core/engine';
import { IPHONE_ID, Refusal } from '../helpers/fake-driver.ts';
import { SETTINGS_NODES, type NodeFixture } from '../helpers/screens.ts';
import { cleanup, harness, openHandle, operation, testCall, type Harness } from '../helpers/harness.ts';
import { deferred, observed, testIdQuery } from '../helpers/engine.ts';

describe('reference lifetime and cancellation', () => {
  it('bounds located bindings while preserving current observation ids', async () => {
    const h = harness();
    await openHandle(h);
    const observation = await observed(h, 'About');
    const expression = { kind: 'custom', type: 'selector', value: 'id=ABOUT' } as const;
    const [oldest] = await h.handle.locate!(expression, operation());
    let newest = oldest!;
    for (let i = 0; i < 2050; i += 1) {
      [newest] = (await h.handle.locate!(expression, operation())) as [SemanticNode];
    }
    await expect(h.handle.perform!(oldest!.ref, { kind: 'tap' }, operation())).rejects.toMatchObject({ code: 'NODE_STALE' });
    await expect(h.handle.perform!(newest.ref, { kind: 'tap' }, operation())).resolves.toBeUndefined();
    await expect(h.handle.perform!(observation.ref, { kind: 'tap' }, operation())).resolves.toBeUndefined();
  });

  it('never dispatches a command or action when its signal is already aborted', async () => {
    const h = harness();
    await openHandle(h);
    const node = await observed(h, 'About');
    const before = h.fake.calls.length;
    const signal = AbortSignal.abort();
    await expect(h.surface.command('home', (driver, call) => driver.home(call), operation(signal))).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(h.handle.perform!(node.ref, { kind: 'tap' }, operation(signal))).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(h.fake.calls).toHaveLength(before);
  });
});

describe('a drag between nodes located on two reads', () => {
  const twin: NodeFixture = { depth: 1, role: 'Cell', label: 'About', identifier: 'ABOUT', rect: { x: 0, y: 600, width: 390, height: 44 } };
  const located = async (h: Harness, testId: string): Promise<SemanticNode> => (await h.handle.locate!(testIdQuery(testId), testCall()))[0]!;

  it('goes from one to the other as the newest read shows them', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    const source = await located(h, 'ABOUT');
    const target = await located(h, 'BackButton');
    await h.handle.perform!(source.ref, { kind: 'dragTo', target: target.ref }, testCall());
    expect(h.fake.lastArgs('drag')).toMatchObject({ from: { x: 195, y: 142 }, to: { x: 195, y: 69 } });
  });

  it('is refused before it is sent when the newest read lists its source nowhere it was', async () => {
    const h = harness({ transition: 0 });
    await openHandle(h);
    h.fake.respond('snapshot', () => ({ nodes: [...SETTINGS_NODES, twin] }));
    const source = await located(h, 'ABOUT');
    h.fake.respond('snapshot', () => ({ nodes: [...SETTINGS_NODES.filter((node) => node.label !== 'About'), twin] }));
    const target = await located(h, 'BackButton');
    await expect(h.handle.perform!(source.ref, { kind: 'dragTo', target: target.ref }, testCall())).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
    expect(h.fake.methods()).not.toContain('drag');
  });
});

describe('video', () => {
  const requested = (h: Harness): string => h.fake.lastArgs('startVideo').path;
  const videoCalls = (h: Harness) => h.fake.methods().filter((method) => method === 'startVideo' || method === 'stopVideo');
  const stops = (h: Harness): number => h.fake.of('stopVideo').length;
  const finish = (h: Harness) => {
    writeFileSync(requested(h), 'mp4 bytes');
    return { path: requested(h), durationMs: 1_200 };
  };
  const recorder = (h: Harness): void => h.fake.respond('stopVideo', () => finish(h));
  const recordingFile = expect.stringMatching(/e2e-mobile-video-[^\\/]+[\\/]video-[0-9a-f]{8}\.mp4$/);
  const fileSegment = { data: expect.any(Blob), startedAt: expect.any(String) };

  it('starts and stops the device recorder into a file of the handle\'s own, returns it as a Blob, and removes it with the handle', async () => {
    const h = harness();
    recorder(h);
    await openHandle(h);
    expect(await h.handle.artifacts!.stopVideo!(operation())).toEqual([]);
    expect(videoCalls(h)).toEqual([]);
    await h.handle.artifacts!.startVideo!(operation());
    expect(h.fake.lastArgs('startVideo')).toEqual({ path: recordingFile, showTouches: false });
    const segments = await h.handle.artifacts!.stopVideo!(operation());
    expect(segments).toEqual([fileSegment]);
    expect(Number.isNaN(Date.parse(segments[0]!.startedAt))).toBe(false);
    const { data } = segments[0] as { data: Blob };
    expect(data.type).toBe('video/mp4');
    expect(await data.text()).toBe('mp4 bytes');
    expect(existsSync(requested(h))).toBe(true);
    await h.handle.dispose(cleanup());
    expect(videoCalls(h)).toEqual(['startVideo', 'stopVideo']);
    expect(existsSync(path.dirname(requested(h)))).toBe(false);
  });

  it('records again on the same handle into a file of its own', async () => {
    const h = harness();
    recorder(h);
    await openHandle(h);
    const files: string[] = [];
    for (let recording = 0; recording < 2; recording += 1) {
      await h.handle.artifacts!.startVideo!(operation());
      expect(await h.handle.artifacts!.stopVideo!(operation())).toEqual([fileSegment]);
      files.push(requested(h));
    }
    expect(new Set(files).size).toBe(2);
    expect(readdirSync(path.dirname(files[0]!)).toSorted()).toEqual(files.map((file) => path.basename(file)).toSorted());
    await h.handle.dispose(cleanup());
    expect(videoCalls(h)).toHaveLength(4);
  });

  it('records on a handle whose app is not open', async () => {
    const h = harness();
    recorder(h);
    await openHandle(h);
    await h.surface.closeApp(operation());
    await h.handle.dispose(cleanup());
    await h.open();
    await h.handle.artifacts!.startVideo!(operation());
    expect(await h.handle.artifacts!.stopVideo!(operation())).toEqual([fileSegment]);
  });

  const failingFirstStart = (h: Harness, delivered: boolean, began: boolean) => {
    let recording = false;
    let starts = 0;
    h.fake.respond('startVideo', () => {
      starts += 1;
      recording = starts > 1 || began;
      if (starts === 1) throw new Refusal('ENGINE_FAILURE', 'the recorder did not answer', { delivered });
    });
    h.fake.respond('stopVideo', () => {
      if (!recording) throw new Refusal('INVALID_ARGUMENT', 'no video is recording');
      recording = false;
      return finish(h);
    });
  };

  it('forgets a start the device refused, with no stop spent on it, and starts a later recording', async () => {
    const h = harness();
    failingFirstStart(h, false, false);
    await openHandle(h);
    await expect(h.handle.artifacts!.startVideo!(operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('the recorder did not answer') });
    expect(await h.handle.artifacts!.stopVideo!(operation())).toEqual([]);
    expect(stops(h)).toBe(0);
    await h.handle.artifacts!.startVideo!(operation());
    expect(await h.handle.artifacts!.stopVideo!(operation())).toEqual([fileSegment]);
    await h.handle.dispose(cleanup());
    expect(stops(h)).toBe(1);
  });

  it('stops a recording that a start which failed after it was sent may have begun', async () => {
    const h = harness();
    failingFirstStart(h, true, true);
    await openHandle(h);
    await expect(h.handle.artifacts!.startVideo!(operation())).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    await expect(h.handle.artifacts!.startVideo!(operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(await h.handle.artifacts!.stopVideo!(operation())).toEqual([fileSegment]);
    await h.handle.artifacts!.startVideo!(operation());
    expect(await h.handle.artifacts!.stopVideo!(operation())).toEqual([fileSegment]);

    const closed = harness();
    failingFirstStart(closed, true, true);
    await openHandle(closed);
    await expect(closed.handle.artifacts!.startVideo!(operation())).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    await closed.handle.dispose(cleanup());
    expect(stops(closed)).toBe(1);
  });

  it('removes the old video if reopening fails and can retry on the next handle', async () => {
    const h = harness();
    failingFirstStart(h, true, false);
    await openHandle(h);
    await expect(h.handle.artifacts!.startVideo!(operation())).rejects.toMatchObject({ code: 'ACTION_MAY_HAVE_COMMITTED' });
    const directory = path.dirname(requested(h));
    await expect(h.handle.artifacts!.stopVideo!(operation())).rejects.toThrow('no video is recording');
    await expect(h.handle.artifacts!.startVideo!(operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await h.handle.dispose(cleanup());
    expect(stops(h)).toBe(2);
    h.fake.respond('openSession', () => { throw new Refusal('ENGINE_FAILURE', 'the device could not reopen'); });
    const before = h.fake.calls.length;
    await expect(h.open()).rejects.toThrow('the device could not reopen');
    expect(h.fake.methods(before).slice(-2)).toEqual(['close', 'openSession']);
    expect(existsSync(directory)).toBe(false);
    h.fake.respond('openSession', () => undefined);
    await h.open();
    expect(h.fake.lastArgs('openSession')).toEqual({ platform: 'ios', deviceId: IPHONE_ID });
    await expect(h.handle.artifacts!.startVideo!(operation())).resolves.toBeUndefined();
  });

  it('forgets a start whose signal was already aborted', async () => {
    const h = harness();
    recorder(h);
    await openHandle(h);
    await expect(h.handle.artifacts!.startVideo!(operation(AbortSignal.abort()))).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(videoCalls(h)).toEqual([]);
    await expect(h.handle.artifacts!.startVideo!(operation())).resolves.toBeUndefined();
    expect(await h.handle.artifacts!.stopVideo!(operation())).toEqual([fileSegment]);
  });

  it('draws the touch indicator only when videoTouches is true', async () => {
    const h = harness({ videoTouches: true });
    recorder(h);
    await openHandle(h);
    await h.handle.artifacts!.startVideo!(operation());
    expect(h.fake.lastArgs('startVideo')).toEqual({ path: recordingFile, showTouches: true });
  });

  it('shares a pending recording stop with another caller and the handle\'s close after cancellation', async () => {
    const h = harness();
    const written = deferred();
    h.fake.respond('stopVideo', () => written.promise.then(() => finish(h)));
    await openHandle(h);
    await h.handle.artifacts!.startVideo!(operation());
    const controller = new AbortController();
    const first = h.handle.artifacts!.stopVideo!(operation(controller.signal));
    await vi.waitFor(() => expect(stops(h)).toBe(1));
    controller.abort();
    await expect(first).rejects.toMatchObject({ code: 'CANCELLED' });

    const second = h.handle.artifacts!.stopVideo!(operation());
    const ending = h.handle.dispose(cleanup());
    written.resolve();
    await expect(second).resolves.toEqual([fileSegment]);
    await ending;
    expect(stops(h)).toBe(1);

    await h.open();
    expect(h.fake.methods()).not.toContain('close');
    await expect(h.handle.artifacts!.startVideo!(operation())).resolves.toBeUndefined();
  });

  it('removes the file of a stop every caller gave up on once it settles, after the handle closed', async () => {
    const h = harness();
    const written = deferred();
    h.fake.respond('startVideo', ({ path: file }) => writeFileSync(file, 'mp4 header'));
    h.fake.respond('stopVideo', () => written.promise.then(() => {
      appendFileSync(requested(h), 'mp4 bytes');
      return { path: requested(h), durationMs: 1 };
    }));
    await openHandle(h);
    await h.handle.artifacts!.startVideo!(operation());
    const budget = new AbortController();
    const stopping = h.handle.artifacts!.stopVideo!(operation(budget.signal));
    await vi.waitFor(() => expect(stops(h)).toBe(1));
    budget.abort();
    await expect(stopping).rejects.toMatchObject({ code: 'CANCELLED' });
    await h.handle.dispose({ signal: AbortSignal.abort() });
    written.resolve();
    await vi.waitFor(() => expect(existsSync(path.dirname(requested(h)))).toBe(false));
  });

  it('removes the file of a recording whose stop failed on the device once the handle\'s close stops it', async () => {
    const h = harness();
    h.fake.respond('startVideo', ({ path: file }) => writeFileSync(file, 'mp4 header'));
    h.fake.respond('stopVideo', () => {
      if (stops(h) === 1) throw new Refusal('ENGINE_FAILURE', 'recorder busy');
      return finish(h);
    });
    await openHandle(h);
    await h.handle.artifacts!.startVideo!(operation());
    await expect(h.handle.artifacts!.stopVideo!(operation())).rejects.toThrow();
    await h.handle.dispose(cleanup());
    expect(stops(h)).toBe(2);
    expect(existsSync(path.dirname(requested(h)))).toBe(false);
  });

  it('keeps the destination for the next handle when the recorder times out during close', async () => {
    const h = harness({ platform: 'android' });
    h.fake.respond('stopVideo', () => {
      if (stops(h) < 3) throw new Refusal('TIMEOUT', 'the recorder is still finishing');
      return finish(h);
    });
    await openHandle(h);
    await h.handle.artifacts!.startVideo!(operation());
    const directory = path.dirname(requested(h));
    await expect(h.handle.artifacts!.stopVideo!(operation())).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    await h.handle.dispose(cleanup());
    expect(existsSync(directory)).toBe(true);

    await h.open();
    expect(h.fake.methods()).not.toContain('close');
    expect(existsSync(directory)).toBe(false);
    await expect(h.handle.artifacts!.startVideo!(operation())).resolves.toBeUndefined();
    await expect(h.handle.artifacts!.stopVideo!(operation())).resolves.toEqual([fileSegment]);
  });

  it('records again after a stop that lost the recording for good', async () => {
    const h = harness();
    h.fake.respond('stopVideo', () => {
      if (stops(h) === 1) throw new Refusal('ENGINE_FAILURE', 'the recording has no index', { delivered: true });
      return finish(h);
    });
    await openHandle(h);
    await h.handle.artifacts!.startVideo!(operation());
    await expect(h.handle.artifacts!.stopVideo!(operation())).rejects.toThrow('the recording has no index');
    await h.handle.artifacts!.startVideo!(operation());
    expect(await h.handle.artifacts!.stopVideo!(operation())).toEqual([fileSegment]);
  });

  it.each([0, 2])('retries a stop that rejects %i promise turns before cleanup after its first caller cancels', async (turns) => {
    const h = harness();
    const busy = deferred();
    h.fake.respond('stopVideo', async () => {
      if (stops(h) > 1) return finish(h);
      await busy.promise;
      throw new Refusal('ENGINE_FAILURE', 'recorder busy');
    });
    await openHandle(h);
    await h.handle.artifacts!.startVideo!(operation());
    const controller = new AbortController();
    const first = h.handle.artifacts!.stopVideo!(operation(controller.signal));
    await vi.waitFor(() => expect(stops(h)).toBe(1));
    controller.abort();
    await expect(first).rejects.toMatchObject({ code: 'CANCELLED' });

    busy.resolve();
    for (let i = 0; i < turns; i += 1) await Promise.resolve();
    await h.handle.dispose(cleanup());
    expect(stops(h)).toBe(2);
  });

  it('does not send a new recording stop for a caller that was already cancelled', async () => {
    const h = harness();
    recorder(h);
    await openHandle(h);
    await h.handle.artifacts!.startVideo!(operation());
    await expect(h.handle.artifacts!.stopVideo!(operation(AbortSignal.abort()))).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(stops(h)).toBe(0);
    await expect(h.handle.artifacts!.stopVideo!(operation())).resolves.toHaveLength(1);
    expect(stops(h)).toBe(1);
  });

  it('stops a start that outlived its budget when the handle closes', async () => {
    const h = harness();
    const begun = deferred();
    h.fake.respond('startVideo', () => begun.promise);
    recorder(h);
    await openHandle(h);
    const budget = new AbortController();
    const starting = h.handle.artifacts!.startVideo!(operation(budget.signal));
    budget.abort();
    await expect(starting).rejects.toThrow();
    begun.resolve();
    await h.handle.dispose(cleanup());
    expect(stops(h)).toBe(1);
  });

  it('closes the device within the cleanup budget when the recorder never finishes its stop', async () => {
    const h = harness();
    h.fake.respond('stopVideo', () => new Promise(() => undefined));
    await openHandle(h);
    await h.handle.artifacts!.startVideo!(operation());
    const directory = path.dirname(requested(h));
    const before = h.fake.calls.length;
    await h.worker.dispose({ ...cleanup(), timeoutMs: 20 });
    expect(h.fake.methods(before)).toEqual(['stopVideo', 'close']);
    expect(existsSync(directory)).toBe(false);
  });

  it('removes the video directory when stop times out and native close fails', async () => {
    const h = harness();
    h.fake.respond('stopVideo', () => { throw new Refusal('TIMEOUT', 'the recorder is still finishing'); });
    h.fake.respond('close', () => { throw new Refusal('ENGINE_FAILURE', 'the keyboard could not be restored'); });
    await openHandle(h);
    await h.handle.artifacts!.startVideo!(operation());
    const directory = path.dirname(requested(h));
    await h.worker.dispose({ ...cleanup(), timeoutMs: 2_000 });
    expect(existsSync(directory)).toBe(false);
  });
});
