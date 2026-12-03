import { describe, expect, it } from 'vitest';
import type { Session } from '../../src/cdp/connection.ts';
import { hasKey, HeldInput, Keyboard, Mouse, type InputTarget } from '../../src/cdp/input.ts';
import { PageTarget } from '../../src/page.ts';

const IS_MAC = process.platform === 'darwin';

/** A page that records the input events sent to it. */
function recorder(): { readonly target: InputTarget; readonly events: Record<string, unknown>[] } {
  const events: Record<string, unknown>[] = [];
  const session = {
    send: (method: string, params: Record<string, unknown> = {}) => {
      events.push({ method, ...params });
      return Promise.resolve({});
    },
  } as unknown as Session;
  return { target: { session }, events };
}

describe('hasKey', () => {
  it('knows the named keys and the characters of a US layout, and no others', () => {
    for (const key of ['Enter', 'Space', 'F12', 'ArrowUp', 'a', 'A', '$', ' ', 'ControlOrMeta']) expect(hasKey(key), key).toBe(true);
    for (const key of ['é', 'ß', '€', 'Nope']) expect(hasKey(key), key).toBe(false);
  });
});

describe('Keyboard', () => {
  it('presses a character as a key down that types it and a key up', async () => {
    const { target, events } = recorder();
    await new Keyboard(target, new HeldInput()).press('a');
    expect(events).toMatchObject([
      { method: 'Input.dispatchKeyEvent', type: 'keyDown', key: 'a', code: 'KeyA', text: 'a', windowsVirtualKeyCode: 65, modifiers: 0 },
      { method: 'Input.dispatchKeyEvent', type: 'keyUp', key: 'a', code: 'KeyA', modifiers: 0 },
    ]);
  });

  it('holds the modifiers around the key, and types nothing with Control held', async () => {
    const { target, events } = recorder();
    const keyboard = new Keyboard(target, new HeldInput());
    await keyboard.down('Shift');
    await keyboard.press('Tab');
    await keyboard.up('Shift');
    await keyboard.down('Control');
    await keyboard.press('A');
    await keyboard.up('Control');
    const downs = events.filter((event) => event['type'] !== 'keyUp');
    expect(downs).toMatchObject([
      { key: 'Shift', code: 'ShiftLeft', modifiers: 8, type: 'rawKeyDown' },
      { key: 'Tab', code: 'Tab', modifiers: 8, type: 'rawKeyDown' },
      { key: 'Control', code: 'ControlLeft', modifiers: 2 },
      { key: 'A', code: 'KeyA', text: '', modifiers: 2, type: 'rawKeyDown' },
    ]);
    expect(keyboard.modifiers().size).toBe(0);
  });

  it('presses ControlOrMeta as the platform\'s own modifier, with the editing command macOS needs named', async () => {
    const { target, events } = recorder();
    const keyboard = new Keyboard(target, new HeldInput());
    await keyboard.down('ControlOrMeta');
    await keyboard.press('A');
    expect(events[0]).toMatchObject({ key: IS_MAC ? 'Meta' : 'Control' });
    expect(events[1]).toMatchObject({ code: 'KeyA', modifiers: IS_MAC ? 4 : 2, commands: IS_MAC ? ['selectAll'] : [] });
  });

  it('refuses a key the layout does not have', async () => {
    const { target, events } = recorder();
    await expect(new Keyboard(target, new HeldInput()).press('é')).rejects.toThrow(/no key "é"/);
    expect(events).toEqual([]);
  });

  it('types a character the layout has no key for as inserted text', async () => {
    const { target, events } = recorder();
    const keyboard = new Keyboard(target, new HeldInput());
    await keyboard.type('é');
    await keyboard.type('x');
    expect(events.map((event) => event['method'])).toEqual(['Input.insertText', 'Input.dispatchKeyEvent', 'Input.dispatchKeyEvent']);
    expect(events[0]).toMatchObject({ text: 'é' });
  });
});

describe('the held input of the launch', () => {
  it('has no default: a keyboard or mouse built without it fails on first use instead of holding input for its own window', async () => {
    const { target } = recorder();
    // @ts-expect-error a keyboard built without its launch's HeldInput would hold keys for its own window only
    const keyboard = new Keyboard(target);
    await expect(keyboard.down('Shift')).rejects.toThrow(TypeError);
    const withHeld = new Keyboard(target, new HeldInput());
    // @ts-expect-error a mouse built without it would hold buttons for its own window only
    const mouse = new Mouse(target, withHeld);
    await expect(mouse.down()).rejects.toThrow(TypeError);
  });
});

describe('Mouse', () => {
  it('clicks as a move, a press, and a release at the point, once per click, with the held modifiers', async () => {
    const { target, events } = recorder();
    const held = new HeldInput();
    const keyboard = new Keyboard(target, held);
    const mouse = new Mouse(target, keyboard, held);
    await keyboard.down('Shift');
    await mouse.click(10, 20, 'left', 2);
    expect(events.slice(1)).toMatchObject([
      { type: 'mouseMoved', x: 10, y: 20, modifiers: 8, buttons: 0 },
      { type: 'mousePressed', button: 'left', clickCount: 1, buttons: 1, x: 10, y: 20, modifiers: 8 },
      { type: 'mouseReleased', button: 'left', clickCount: 1, buttons: 0 },
      { type: 'mousePressed', clickCount: 2 },
      { type: 'mouseReleased', clickCount: 2 },
    ]);
  });

  it('moves with the button held, and releases where the pointer went', async () => {
    const { target, events } = recorder();
    const held = new HeldInput();
    const mouse = new Mouse(target, new Keyboard(target, held), held);
    await mouse.move(1, 1);
    await mouse.down();
    await mouse.move(50, 60);
    await mouse.up();
    expect(events.map((event) => event['type'])).toEqual(['mouseMoved', 'mousePressed', 'mouseMoved', 'mouseReleased']);
    expect(events[2]).toMatchObject({ x: 50, y: 60, button: 'left', buttons: 1 });
    expect(events[3]).toMatchObject({ x: 50, y: 60, buttons: 0 });
  });

  it('sends held buttons and modifiers on wheel events', async () => {
    const { target, events } = recorder();
    const page = new PageTarget('1', target.session, 'file:///1.html');
    await page.keyboard.down('Shift');
    await page.mouse.down('left');
    await page.mouse.wheel(0, 120);
    expect(events.at(-1)).toMatchObject({ type: 'mouseWheel', buttons: 1, modifiers: 8, deltaX: 0, deltaY: 120 });
  });
});

describe('HeldInput across windows', () => {
  it('carries held keys and buttons across windows, preserves prior owners on repeat, and ignores closed or rejected presses', async () => {
    const first = recorder();
    const second = recorder();
    const one = new PageTarget('1', first.target.session, 'file:///1.html');
    const two = new PageTarget('2', second.target.session, 'file:///2.html', one);

    await one.keyboard.down('Shift');
    await one.mouse.down('left');
    expect(two.keyboard.holds('Shift')).toBe(true);
    await two.keyboard.press('Tab');
    await two.mouse.wheel(0, 60);
    expect(second.events[0]).toMatchObject({ type: 'rawKeyDown', key: 'Tab', modifiers: 8 });
    expect(second.events[2]).toMatchObject({ type: 'mouseWheel', buttons: 1, modifiers: 8 });
    await two.keyboard.up('Shift');
    await two.mouse.up('left');

    first.events.length = 0;
    await one.keyboard.press('Tab');
    await one.mouse.move(10, 10);
    expect(first.events[0]).toMatchObject({ type: 'rawKeyDown', key: 'Tab', modifiers: 0 });
    expect(first.events[2]).toMatchObject({ type: 'mouseMoved', button: 'none', buttons: 0, modifiers: 0 });

    // `up('Shift')` clears a `ShiftRight` hold as on `main`, and `press('Shift')` clears an existing `Shift` hold.
    await one.keyboard.down('ShiftRight');
    await two.keyboard.up('Shift');
    expect(one.keyboard.holds('Shift')).toBe(false);
    await one.keyboard.down('Shift');
    await one.keyboard.press('Shift');
    expect(one.keyboard.holds('Shift')).toBe(false);

    // Releasing one of two held buttons sets `mouseMoved.button` to `'none'`, matching `main`.
    await one.mouse.down('left');
    await one.mouse.down('right');
    await one.mouse.up('right');
    first.events.length = 0;
    await one.mouse.move(11, 11);
    expect(first.events[0]).toMatchObject({ type: 'mouseMoved', button: 'none', buttons: 1 });
    await one.mouse.up('left');

    // Repeating `down` in `two` keeps `one` as an owner when `two` closes, while releasing what only `two` pressed.
    await one.keyboard.down('Shift');
    await one.mouse.down('left');
    second.events.length = 0;
    await two.keyboard.down('Shift');
    await two.mouse.down('left');
    expect(second.events[0]).toMatchObject({ key: 'Shift', autoRepeat: true });
    await two.keyboard.down('Meta');
    await two.mouse.down('right');
    two.emit('close');
    first.events.length = 0;
    await one.mouse.move(12, 12);
    expect(first.events[0]).toMatchObject({ type: 'mouseMoved', button: 'none', buttons: 1, modifiers: 8 });
    await one.keyboard.up('Shift');
    await one.mouse.up('left');

    // Rejected `down` (shared or local) and rejected `up` on another window leave surviving state intact.
    let failOnThree = true;
    const thirdEvents: Record<string, unknown>[] = [];
    const rejectingSession = {
      send: (_method: string, params: Record<string, unknown> = {}) => {
        if (failOnThree) return Promise.reject(new Error('Target closed'));
        thirdEvents.push(params);
        return Promise.resolve({});
      },
    } as unknown as Session;
    const three = new PageTarget('3', rejectingSession, 'file:///3.html', one);
    await expect(three.keyboard.down('Shift')).rejects.toThrow('Target closed');
    await expect(three.mouse.down('left')).rejects.toThrow('Target closed');
    await expect(three.keyboard.down('Alt', { local: true })).rejects.toThrow('Target closed');
    await expect(three.mouse.down('middle', 1, { local: true })).rejects.toThrow('Target closed');
    failOnThree = false;
    await three.mouse.move(1, 1);
    expect(thirdEvents[0]).toMatchObject({ type: 'mouseMoved', button: 'none', buttons: 0, modifiers: 0 });
    failOnThree = true;
    first.events.length = 0;
    await one.mouse.move(13, 13);
    expect(first.events[0]).toMatchObject({ type: 'mouseMoved', button: 'none', buttons: 0, modifiers: 0 });

    // A rejected `up` on another window still releases, as one that lands does.
    await one.keyboard.down('Shift');
    await one.mouse.down('left');
    await expect(three.keyboard.up('Shift')).rejects.toThrow('Target closed');
    await expect(three.mouse.up('left')).rejects.toThrow('Target closed');
    first.events.length = 0;
    await one.mouse.move(15, 15);
    expect(first.events[0]).toMatchObject({ type: 'mouseMoved', button: 'none', buttons: 0, modifiers: 0 });

    // A rejected `up` never revives an owner that closed while `up` was in flight.
    let rejectPendingUp: (() => void)[] = [];
    const pendingUpSession = {
      send: () => new Promise<object>((_resolve, reject) => void rejectPendingUp.push(() => reject(new Error('Target closed')))),
    } as unknown as Session;
    const doomed = new PageTarget('doomed', pendingUpSession, 'file:///doomed.html', one);
    const transientOwner = new PageTarget('transient', recorder().target.session, 'file:///transient.html', one);
    await transientOwner.keyboard.down('Shift');
    await transientOwner.mouse.down('left');
    const inFlightKeyUp = doomed.keyboard.up('Shift').catch(() => 'rejected');
    const inFlightMouseUp = doomed.mouse.up('left').catch(() => 'rejected');
    transientOwner.emit('close');
    for (const reject of rejectPendingUp.splice(0)) reject();
    expect(await Promise.all([inFlightKeyUp, inFlightMouseUp])).toEqual(['rejected', 'rejected']);
    first.events.length = 0;
    await one.mouse.move(16, 16);
    expect(first.events[0]).toMatchObject({ type: 'mouseMoved', button: 'none', buttons: 0, modifiers: 0 });

    // Nor does it undo a newer successful `up`.
    await one.keyboard.down('Shift');
    await one.mouse.down('left');
    const staleKeyUp = doomed.keyboard.up('Shift').catch(() => 'rejected');
    const staleMouseUp = doomed.mouse.up('left').catch(() => 'rejected');
    await one.keyboard.down('Shift');
    await one.mouse.down('left');
    await one.keyboard.up('Shift');
    await one.mouse.up('left');
    for (const reject of rejectPendingUp.splice(0)) reject();
    await Promise.all([staleKeyUp, staleMouseUp]);
    first.events.length = 0;
    await one.mouse.move(17, 17);
    expect(first.events[0]).toMatchObject({ type: 'mouseMoved', button: 'none', buttons: 0, modifiers: 0 });

    // Crashing a page clears its local key presses, pinned chord modifiers, and local button presses.
    let hangOne = true;
    const gatedOneSession = {
      send: (_method: string, params: Record<string, unknown> = {}) => {
        first.events.push(params);
        return hangOne ? new Promise<object>(() => undefined) : Promise.resolve({});
      },
    } as unknown as Session;
    const crashing = new PageTarget('4', gatedOneSession, 'file:///4.html', one);
    void crashing.keyboard.press('Shift');
    crashing.keyboard.pinModifier('Alt');
    void crashing.mouse.down('middle', 1, { local: true });
    await new Promise((resolve) => setTimeout(resolve, 2));
    hangOne = false;
    crashing.crashed();
    first.events.length = 0;
    await crashing.mouse.move(14, 14);
    expect(first.events[0]).toMatchObject({ type: 'mouseMoved', button: 'none', buttons: 0, modifiers: 0 });
  });
});

describe('held input shared across windows', () => {
  it('keeps a newer press\'s button when an older press on a closing window rejects', async () => {
    const first = recorder();
    const one = new PageTarget('1', first.target.session, 'file:///1.html');
    const rejectPending: (() => void)[] = [];
    const pendingSession = {
      send: () => new Promise<object>((_resolve, reject) => void rejectPending.push(() => reject(new Error('Target closed')))),
    } as unknown as Session;
    const doomed = new PageTarget('doomed', pendingSession, 'file:///doomed.html', one);
    const stale = doomed.mouse.down('left').catch(() => 'rejected');
    await one.mouse.down('right');
    for (const reject of rejectPending.splice(0)) reject();
    expect(await stale).toBe('rejected');
    first.events.length = 0;
    await one.mouse.move(5, 5);
    expect(first.events[0]).toMatchObject({ type: 'mouseMoved', button: 'right', buttons: 2 });
  });

  it('restores the last button after a rejected press of a button another window still holds', async () => {
    const first = recorder();
    const one = new PageTarget('1', first.target.session, 'file:///1.html');
    const closed = { send: () => Promise.reject(new Error('Target closed')) } as unknown as Session;
    const doomed = new PageTarget('doomed', closed, 'file:///doomed.html', one);
    await one.mouse.down('left');
    await one.mouse.down('right');
    await expect(doomed.mouse.down('left')).rejects.toThrow('Target closed');
    first.events.length = 0;
    await one.mouse.move(5, 5);
    expect(first.events[0]).toMatchObject({ type: 'mouseMoved', button: 'right', buttons: 3 });
  });

  it('keeps a newer press of the same button, and a newer release, when an older press rejects', async () => {
    const rejectPending: (() => void)[] = [];
    const pendingSession = {
      send: () => new Promise<object>((_resolve, reject) => void rejectPending.push(() => reject(new Error('Target closed')))),
    } as unknown as Session;
    for (const later of ['press', 'release'] as const) {
      const first = recorder();
      const one = new PageTarget('1', first.target.session, 'file:///1.html');
      const three = new PageTarget('3', recorder().target.session, 'file:///3.html', one);
      const doomed = new PageTarget('doomed', pendingSession, 'file:///doomed.html', one);
      // A rollback here would put `right` back as the last button: it is still held.
      await one.mouse.down(later === 'press' ? 'right' : 'left');
      await one.mouse.down('right');
      const stale = doomed.mouse.down('middle').catch(() => 'rejected');
      if (later === 'press') await three.mouse.down('middle');
      else await one.mouse.up('left');
      for (const reject of rejectPending.splice(0)) reject();
      expect(await stale).toBe('rejected');
      first.events.length = 0;
      await one.mouse.move(5, 5);
      expect(first.events[0], later).toMatchObject(later === 'press' ? { type: 'mouseMoved', button: 'middle', buttons: 6 } : { type: 'mouseMoved', button: 'none', buttons: 2 });
    }
  });

  it('rolls a rejected press back to none when a closed window let go of the previous last button meanwhile', async () => {
    const rejectPending: (() => void)[] = [];
    const pendingSession = {
      send: () => new Promise<object>((_resolve, reject) => void rejectPending.push(() => reject(new Error('Target closed')))),
    } as unknown as Session;
    const first = recorder();
    const one = new PageTarget('1', first.target.session, 'file:///1.html');
    const two = new PageTarget('2', recorder().target.session, 'file:///2.html', one);
    const doomed = new PageTarget('doomed', pendingSession, 'file:///doomed.html', one);
    await two.mouse.down('right');
    const stale = doomed.mouse.down('middle').catch(() => 'rejected');
    two.emit('close');
    for (const reject of rejectPending.splice(0)) reject();
    expect(await stale).toBe('rejected');
    first.events.length = 0;
    await one.mouse.move(5, 5);
    expect(first.events[0]).toMatchObject({ type: 'mouseMoved', button: 'none', buttons: 0 });
  });

  it('keeps a window\'s own hold when its repeated press of that button fails', async () => {
    const first = recorder();
    const one = new PageTarget('1', first.target.session, 'file:///1.html');
    let failing = false;
    const flaky = { send: () => (failing ? Promise.reject(new Error('timed out')) : Promise.resolve({})) } as unknown as Session;
    const two = new PageTarget('2', flaky, 'file:///2.html', one);
    await two.mouse.down('left');
    failing = true;
    await expect(two.mouse.down('left')).rejects.toThrow('timed out');
    first.events.length = 0;
    await one.mouse.move(5, 5);
    expect(first.events[0]).toMatchObject({ type: 'mouseMoved', button: 'left', buttons: 1 });
  });

  it('commits a release on a closing window at once, keeping a newer press\'s button', async () => {
    const first = recorder();
    const one = new PageTarget('1', first.target.session, 'file:///1.html');
    const three = new PageTarget('3', recorder().target.session, 'file:///3.html', one);
    const rejectPending: (() => void)[] = [];
    const pendingSession = {
      send: () => new Promise<object>((_resolve, reject) => void rejectPending.push(() => reject(new Error('Target closed')))),
    } as unknown as Session;
    const doomed = new PageTarget('doomed', pendingSession, 'file:///doomed.html', one);
    await one.mouse.down('left');
    const stale = doomed.mouse.up('left').catch(() => 'rejected');
    await three.mouse.down('right');
    for (const reject of rejectPending.splice(0)) reject();
    expect(await stale).toBe('rejected');
    first.events.length = 0;
    await one.mouse.move(5, 5);
    expect(first.events[0]).toMatchObject({ type: 'mouseMoved', button: 'right', buttons: 2 });
  });

  it('releases a held button the same way for a failed single and double click in a closing window', async () => {
    const closed = { send: () => Promise.reject(new Error('Target closed')) } as unknown as Session;
    for (const clickCount of [1, 2]) {
      const first = recorder();
      const one = new PageTarget('1', first.target.session, 'file:///1.html');
      const doomed = new PageTarget('doomed', closed, 'file:///doomed.html', one);
      await one.mouse.down('left');
      await expect(doomed.mouse.click(5, 5, 'left', clickCount)).rejects.toThrow('Target closed');
      first.events.length = 0;
      await one.mouse.move(6, 6);
      expect(first.events[0], `clickCount ${clickCount}`).toMatchObject({ type: 'mouseMoved', button: 'none', buttons: 0 });
    }
  });

  it('releases a held key the same way for one and two overlapping failed releases', async () => {
    const closed = { send: () => Promise.reject(new Error('Target closed')) } as unknown as Session;
    for (const releases of [1, 2]) {
      const one = new PageTarget('1', recorder().target.session, 'file:///1.html');
      await one.keyboard.down('Shift');
      const pending = Array.from({ length: releases }, (_, n) => new PageTarget(`doomed${n}`, closed, 'file:///doomed.html', one).keyboard.up('Shift').catch(() => 'rejected'));
      expect(await Promise.all(pending)).toEqual(Array(releases).fill('rejected'));
      expect(one.keyboard.holds('Shift'), `releases ${releases}`).toBe(false);
    }
  });

  it('releases a held button at a gesture\'s release, as a tap does', async () => {
    const first = recorder();
    const one = new PageTarget('1', first.target.session, 'file:///1.html');
    await one.mouse.down('left');
    await one.mouse.down('left', 1, { local: true });
    first.events.length = 0;
    await one.mouse.up('left', 1, { local: true });
    await one.mouse.move(6, 6);
    expect(first.events).toMatchObject([
      { type: 'mouseReleased', button: 'left', buttons: 0 },
      { type: 'mouseMoved', button: 'none', buttons: 0 },
    ]);
  });

  it('keeps Shift while another Shift key is held, and releases both by the plain name', async () => {
    const first = recorder();
    const one = new PageTarget('1', first.target.session, 'file:///1.html');
    const two = new PageTarget('2', recorder().target.session, 'file:///2.html', one);
    await one.keyboard.down('ShiftRight');
    await two.keyboard.down('ShiftLeft');
    await two.keyboard.up('ShiftLeft');
    first.events.length = 0;
    await one.mouse.move(6, 6);
    expect(first.events[0]).toMatchObject({ type: 'mouseMoved', modifiers: 8 });
    // `two` let go of its own Shift key: closing `one` releases Shift.
    one.emit('close');
    expect(two.keyboard.holds('Shift')).toBe(false);

    const three = new PageTarget('3', first.target.session, 'file:///3.html');
    await three.keyboard.down('ShiftRight');
    await three.keyboard.up('Shift');
    expect(three.keyboard.holds('Shift')).toBe(false);
    first.events.length = 0;
    await three.keyboard.down('ShiftRight');
    expect(first.events[0]).toMatchObject({ type: 'rawKeyDown', code: 'ShiftRight', autoRepeat: false });
  });

  it('releases a key held in one window when another window presses it, as one keyboard does', async () => {
    const one = new PageTarget('1', recorder().target.session, 'file:///1.html');
    const two = new PageTarget('2', recorder().target.session, 'file:///2.html', one);
    await one.keyboard.down('Shift');
    expect(two.keyboard.holds('Shift')).toBe(true);
    await two.keyboard.press('Shift');
    expect(one.keyboard.holds('Shift')).toBe(false);
  });

  it('releases a button held in one window when another window clicks with it, as one mouse does', async () => {
    const first = recorder();
    const one = new PageTarget('1', first.target.session, 'file:///1.html');
    const two = new PageTarget('2', recorder().target.session, 'file:///2.html', one);
    await one.mouse.down('left');
    await two.mouse.click(5, 5, 'right');
    first.events.length = 0;
    await one.mouse.move(6, 6);
    expect(first.events[0]).toMatchObject({ type: 'mouseMoved', button: 'none', buttons: 1 });
    await two.mouse.click(5, 5);
    first.events.length = 0;
    await one.mouse.move(7, 7);
    expect(first.events[0]).toMatchObject({ type: 'mouseMoved', button: 'none', buttons: 0 });
  });

  it('sends a first press for a key whose only holder closed or whose press was rejected, and a repeat for one another window still holds', async () => {
    const first = recorder();
    const one = new PageTarget('1', first.target.session, 'file:///1.html');
    const closing = new PageTarget('2', recorder().target.session, 'file:///2.html', one);
    const rejecting = new PageTarget('3', { send: () => Promise.reject(new Error('Target closed')) } as unknown as Session, 'file:///3.html', one);
    await one.keyboard.down('z');
    await closing.keyboard.down('z');
    await closing.keyboard.down('x');
    closing.emit('close');
    await expect(rejecting.keyboard.down('z')).rejects.toThrow('Target closed');
    await expect(rejecting.keyboard.down('y')).rejects.toThrow('Target closed');
    first.events.length = 0;
    for (const key of ['x', 'y', 'z']) await one.keyboard.down(key);
    expect(first.events).toMatchObject([
      { key: 'x', autoRepeat: false },
      { key: 'y', autoRepeat: false },
      { key: 'z', autoRepeat: true },
    ]);
  });

  it('names a gesture\'s own button on its window\'s moves while the test holds another', async () => {
    const { target, events } = recorder();
    const page = new PageTarget('1', target.session, 'file:///1.html');
    await page.mouse.down('right');
    await page.mouse.down('left', 1, { local: true });
    await page.mouse.move(5, 5);
    expect(events.at(-1)).toMatchObject({ type: 'mouseMoved', button: 'left', buttons: 3 });
  });
});
