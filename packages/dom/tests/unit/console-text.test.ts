import { describe, expect, it } from 'vitest';
import type { Protocol } from 'devtools-protocol';
import { consoleText, exceptionEvent, locationOf } from '../../src/cdp/console-text.ts';

function frame(lineNumber: number, columnNumber: number, functionName = 'load'): Protocol.Runtime.CallFrame {
  return { functionName, scriptId: '1', url: 'file:///app/index.js', lineNumber, columnNumber };
}

function thrown(details: Partial<Protocol.Runtime.ExceptionDetails>): Protocol.Runtime.ExceptionDetails {
  return { exceptionId: 1, text: 'Uncaught', lineNumber: 0, columnNumber: 0, ...details };
}

describe('consoleText', () => {
  it('joins a console call\'s arguments as a terminal prints them', () => {
    expect(
      consoleText([
        { type: 'string', value: 'count' },
        { type: 'number', value: 3 },
        { type: 'number', unserializableValue: 'NaN' },
        { type: 'undefined' },
        { type: 'object', subtype: 'null', value: null },
        { type: 'boolean', value: false },
      ]),
    ).toBe('count 3 NaN undefined null false');
  });

  it('prints an object and an array from their previews, and an error as its description', () => {
    const object: Protocol.Runtime.RemoteObject = { type: 'object', className: 'Object', description: 'Object', preview: { type: 'object', overflow: false, properties: [{ name: 'a', type: 'number', value: '1' }, { name: 'b', type: 'object', value: 'Object' }] } };
    const array: Protocol.Runtime.RemoteObject = { type: 'object', subtype: 'array', description: 'Array(3)', preview: { type: 'object', subtype: 'array', overflow: true, properties: [{ name: '0', type: 'number', value: '1' }, { name: '1', type: 'number', value: '2' }] } };
    const error: Protocol.Runtime.RemoteObject = { type: 'object', subtype: 'error', description: 'Error: boom\n    at main.js:1:1' };
    expect(consoleText([object])).toBe('{a: 1, b: Object}');
    expect(consoleText([array])).toBe('[1, 2]');
    expect(consoleText([error])).toBe('Error: boom\n    at main.js:1:1');
    expect(consoleText([{ type: 'function', description: 'function run() {}' }])).toBe('function run() {}');
  });

  it('prints a date, a map, a set, a regular expression, and a typed array as their description, not their internals', () => {
    const subtyped = (subtype: NonNullable<Protocol.Runtime.ObjectPreview['subtype']>, description: string, properties: Protocol.Runtime.PropertyPreview[] = []): Protocol.Runtime.RemoteObject => ({
      type: 'object',
      subtype,
      description,
      preview: { type: 'object', subtype, overflow: false, properties },
    });
    expect(
      consoleText([
        subtyped('date', 'Invalid Date'),
        subtyped('map', 'Map(2)', [{ name: 'size', type: 'number', value: '2' }]),
        subtyped('set', 'Set(3)', [{ name: 'size', type: 'number', value: '3' }]),
        subtyped('regexp', '/a+b/gi', [{ name: 'lastIndex', type: 'number', value: '0' }]),
        subtyped('typedarray', 'Uint8Array(3)', [{ name: '0', type: 'number', value: '1' }]),
        subtyped('node', 'body', [{ name: 'text', type: 'string', value: '' }]),
      ]),
    ).toBe('Invalid Date Map(2) Set(3) /a+b/gi Uint8Array(3) body');
  });

  it('prints a preview value V8 shortened as …, so no part of a secret in it reaches the log', () => {
    const token = `tok_${'a1b2c3d4e5'.repeat(14)}`;
    const shortened = `${token.slice(0, 50)}…${token.slice(-49)}`;
    const described = `${'x'.repeat(99)}…`;
    const note = `${'n'.repeat(50)}…`;
    const object: Protocol.Runtime.RemoteObject = { type: 'object', className: 'Object', description: 'Object', preview: { type: 'object', overflow: false, properties: [{ name: 'token', type: 'string', value: shortened }, { name: 'view', type: 'object', value: described }, { name: 'note', type: 'string', value: note }] } };
    const array: Protocol.Runtime.RemoteObject = { type: 'object', subtype: 'array', description: 'Array(1)', preview: { type: 'object', subtype: 'array', overflow: false, properties: [{ name: '0', type: 'string', value: shortened }] } };
    expect(consoleText([object, array])).toBe(`{token: …, view: …, note: ${note}} […]`);
    expect(consoleText([{ type: 'string', value: token }])).toBe(token);
  });

  it('prints a symbol as V8 describes it, since the protocol sends it with no value', () => {
    expect(consoleText([{ type: 'string', value: 'id' }, { type: 'symbol', description: 'Symbol(session)', objectId: '1' }])).toBe('id Symbol(session)');
  });
});

describe('locationOf', () => {
  it('counts the top frame\'s line and column from 1', () => {
    expect(locationOf({ callFrames: [frame(11, 4), frame(0, 0)] })).toEqual({ url: 'file:///app/index.js', line: 12, column: 5 });
  });

  it('leaves out a line or column of -1, and a frame with no URL', () => {
    expect(locationOf({ callFrames: [frame(-1, -1)] })).toEqual({ url: 'file:///app/index.js' });
    expect(locationOf({ callFrames: [frame(3, -1)] })).toEqual({ url: 'file:///app/index.js', line: 4 });
    expect(locationOf({ callFrames: [{ ...frame(3, 2), url: '' }] })).toBeUndefined();
    expect(locationOf(undefined)).toBeUndefined();
  });
});

describe('exceptionEvent', () => {
  it('reads an error\'s name, message, and stack from its description, with no location', () => {
    const entry = exceptionEvent(thrown({
      exception: { type: 'object', subtype: 'error', className: 'TypeError', description: 'TypeError: x is undefined\n    at load (file:///app/index.js:3:1)' },
      stackTrace: { callFrames: [frame(2, 0)] },
      url: 'file:///app/index.js',
      lineNumber: 2,
    }));
    expect(entry).toEqual({
      type: 'pageError',
      error: { name: 'TypeError', message: 'x is undefined', stack: 'TypeError: x is undefined\n    at load (file:///app/index.js:3:1)' },
    });
  });

  it('names an error thrown with no message', () => {
    const described = (className: string, description: string) => exceptionEvent(thrown({ exception: { type: 'object', subtype: 'error', className, description } })).error;
    expect(described('TypeError', 'TypeError\n    at load (file:///app/index.js:3:1)')).toEqual({ name: 'TypeError', message: '', stack: 'TypeError\n    at load (file:///app/index.js:3:1)' });
    expect(described('Refused', 'Refused\n    at load (file:///app/index.js:3:1)')).toEqual({ name: 'Refused', message: '', stack: 'Refused\n    at load (file:///app/index.js:3:1)' });
    expect(exceptionEvent(thrown({ text: 'Uncaught TypeError', stackTrace: { callFrames: [frame(2, 0)] } })).error)
      .toEqual({ name: 'TypeError', message: '', stack: 'TypeError\n    at load (file:///app/index.js:3:1)' });
  });

  it('names an error whose own name is no identifier by that whole name', () => {
    const described = (name: string, description: string) => exceptionEvent(thrown({
      exception: { type: 'object', subtype: 'error', className: 'Error', description, preview: { type: 'object', subtype: 'error', overflow: false, properties: [{ name: 'name', type: 'string', value: name }] } },
    })).error;
    expect(described('HTTP Error', 'HTTP Error: blocked: by policy\n    at load (file:///app/index.js:3:1)')).toEqual({ name: 'HTTP Error', message: 'blocked: by policy', stack: 'HTTP Error: blocked: by policy\n    at load (file:///app/index.js:3:1)' });
    expect(described('Not-Found', 'Not-Found\n    at load (file:///app/index.js:3:1)')).toEqual({ name: 'Not-Found', message: '', stack: 'Not-Found\n    at load (file:///app/index.js:3:1)' });
    expect(described('', 'Error: a: b\n    at load (file:///app/index.js:3:1)')).toEqual({ name: '', message: 'a: b', stack: 'Error: a: b\n    at load (file:///app/index.js:3:1)' });
  });

  it('keeps a line of an error\'s message that reads like a frame in the message', () => {
    const described = (message: string, description: string) => exceptionEvent(thrown({
      exception: { type: 'object', subtype: 'error', className: 'Error', description, preview: { type: 'object', subtype: 'error', overflow: false, properties: [{ name: 'message', type: 'string', value: message }] } },
    })).error;
    expect(described('private-prefix\n    at private-suffix', 'Error: private-prefix\n    at private-suffix\n    at load (file:///app/index.js:3:1)')).toEqual({
      name: 'Error',
      message: 'private-prefix\n    at private-suffix',
      stack: 'Error: private-prefix\n    at private-suffix\n    at load (file:///app/index.js:3:1)',
    });
    const long = `${'a'.repeat(60)}\n    at ${'b'.repeat(60)}`;
    expect(described(`${long.slice(0, 50)}…${long.slice(-49)}`, `Error: ${long}\n    at load (file:///app/index.js:3:1)`)).toEqual({
      name: 'Error',
      message: long,
      stack: `Error: ${long}\n    at load (file:///app/index.js:3:1)`,
    });
    expect(exceptionEvent(thrown({ text: 'Uncaught Error: private-prefix\n    at private-suffix', stackTrace: { callFrames: [frame(2, 0)] } })).error).toEqual({
      name: 'Error',
      message: 'private-prefix\n    at private-suffix',
      stack: 'Error: private-prefix\n    at private-suffix\n    at load (file:///app/index.js:3:1)',
    });
  });

  it('keeps a thrown value that is no error as the message', () => {
    expect(exceptionEvent(thrown({ text: 'Uncaught (in promise)', exception: { type: 'string', value: 'TypeError' } })).error).toEqual({ name: '', message: 'TypeError', stack: '' });
    expect(exceptionEvent(thrown({ text: 'Uncaught', exception: { type: 'number', value: 7, description: '7' } })).error).toEqual({ name: '', message: '7', stack: '' });
  });

  it('prints a frame with no position without one', () => {
    const entry = exceptionEvent(thrown({ text: 'Uncaught Error: boom', stackTrace: { callFrames: [frame(-1, -1), frame(4, -1, '')] } }));
    expect(entry.error?.stack).toBe('Error: boom\n    at load (file:///app/index.js)\n    at file:///app/index.js:5');
  });
});
