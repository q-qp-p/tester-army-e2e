import { describe, expect, it } from 'vitest';
import { hasKey, Keyboard, parseChord } from '../../src/input.ts';
import { BidiConnection, type BidiTransport } from '../../src/protocol/connection.ts';

/** A keyboard over a connection that answers every command with success. */
function keyboard(): Keyboard {
  let receive: (message: string) => void = () => undefined;
  const transport: BidiTransport = {
    send: (message) => {
      const { id } = JSON.parse(message) as { id: number };
      queueMicrotask(() => receive(JSON.stringify({ type: 'success', id, result: {} })));
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  };
  return new Keyboard(new BidiConnection(transport), () => 'context');
}

describe('parseChord', () => {
  it('reads a key alone and after modifiers', () => {
    expect(parseChord('Enter')).toEqual({ key: 'Enter', modifiers: [] });
    expect(parseChord('Control+Shift+ArrowLeft')).toEqual({ key: 'ArrowLeft', modifiers: ['Control', 'Shift'] });
  });

  it('reads the plus key alone and after a modifier', () => {
    expect(parseChord('+')).toEqual({ key: '+', modifiers: [] });
    expect(parseChord('Shift++')).toEqual({ key: '+', modifiers: ['Shift'] });
  });

  it('turns a code key into the character it types, shifted when Shift is held', () => {
    expect(parseChord('KeyA')).toEqual({ key: 'a', modifiers: [] });
    expect(parseChord('Shift+KeyA')).toEqual({ key: 'A', modifiers: ['Shift'] });
    expect(parseChord('Shift+Digit1')).toEqual({ key: '!', modifiers: ['Shift'] });
  });

  it('refuses an empty chord, a trailing plus, an unknown key, and a repeated modifier', () => {
    expect(parseChord('')).toBeUndefined();
    expect(parseChord('Shift+')).toBeUndefined();
    expect(parseChord('a+')).toBeUndefined();
    expect(parseChord('NoSuchKey')).toBeUndefined();
    expect(parseChord('Shift+Shift+a')).toBeUndefined();
    expect(parseChord('a+b')).toBeUndefined();
  });

  it('refuses a name every object inherits, which is no key', () => {
    for (const key of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      expect(hasKey(key)).toBe(false);
      expect(parseChord(key)).toBeUndefined();
      expect(parseChord(`Shift+${key}`)).toBeUndefined();
    }
  });

  it('knows the numpad and the sided modifiers', () => {
    for (const key of ['NumpadEnter', 'NumpadDecimal', 'Numpad0', 'ShiftLeft', 'ControlRight', 'Meta']) expect(hasKey(key)).toBe(true);
  });

  it('refuses a control or private-use character, which the protocol would read as a raw key code', () => {
    for (const key of ['\uE008', '\uE006', '\u0007', '\u200B']) expect(hasKey(key)).toBe(false);
    for (const key of ['a', 'é', '+', '\n', '\r']) expect(hasKey(key)).toBe(true);
    expect(parseChord('Shift+\uE008')).toBeUndefined();
  });
});

describe('Keyboard', () => {
  it('holds a plain modifier while either side of it is down', async () => {
    const keys = keyboard();
    await keys.down('ShiftRight');
    expect(keys.holds('Shift')).toBe(true);
    expect(keys.holds('ShiftLeft')).toBe(false);
    await keys.up('ShiftRight');
    expect(keys.holds('Shift')).toBe(false);
  });

  it('forgets a held key once a press released it', async () => {
    const keys = keyboard();
    await keys.down('Shift');
    await keys.press('Shift');
    expect(keys.holds('Shift')).toBe(false);
  });

  it('forgets a held key once typing it released it', async () => {
    const keys = keyboard();
    await keys.down('a');
    await keys.type('ab');
    expect(keys.holds('a')).toBe(false);
  });
});
