import type { Protocol } from 'devtools-protocol';
import type { EngineEvent, LogLevel, LogLocation } from '@e2e-dev/core/engine';

export function consoleText(args: readonly Protocol.Runtime.RemoteObject[]): string {
  return args.map(argumentText).join(' ');
}

function argumentText(arg: Protocol.Runtime.RemoteObject): string {
  if (arg.unserializableValue !== undefined) return arg.unserializableValue;
  if (arg.type === 'symbol') return arg.description ?? 'Symbol()';
  if (arg.type === 'string') return String(arg.value);
  if (arg.type === 'undefined') return 'undefined';
  if (arg.type !== 'object' && arg.type !== 'function') return String(arg.value);
  if (arg.subtype === 'null') return 'null';
  const plain = arg.subtype === 'array' || (arg.subtype === undefined && arg.className === 'Object');
  if (!plain || arg.preview === undefined) return arg.description ?? arg.type;
  return previewText(arg.preview);
}

function previewText(preview: Protocol.Runtime.ObjectPreview): string {
  if (preview.subtype === 'array') return `[${preview.properties.filter((property) => Number(property.name) >= 0).map(propertyText).join(', ')}]`;
  return `{${preview.properties.map((property) => `${property.name}: ${propertyText(property)}`).join(', ')}}`;
}

function propertyText({ value }: Protocol.Runtime.PropertyPreview): string {
  if (value === undefined) return 'undefined';
  return value.length === 100 && (value[50] === '…' || value[99] === '…') ? '…' : value;
}

export function levelOf(type: string): LogLevel {
  if (type === 'error' || type === 'assert') return 'error';
  if (type === 'warning') return 'warning';
  if (type === 'debug' || type === 'trace') return 'debug';
  return 'info';
}

function position(fromZero: number): number | undefined {
  return Number.isSafeInteger(fromZero) && fromZero >= 0 ? fromZero + 1 : undefined;
}

export function locationOf(stackTrace: Protocol.Runtime.StackTrace | undefined): LogLocation | undefined {
  const frame = stackTrace?.callFrames[0];
  if (frame === undefined || frame.url === '') return undefined;
  const line = position(frame.lineNumber);
  const column = position(frame.columnNumber);
  return { url: frame.url, ...(line === undefined ? {} : { line }), ...(column === undefined ? {} : { column }) };
}

const ERROR_NAME = /^([A-Za-z_$][\w$]*): /;

const BARE_ERROR_NAME = /^(?:[A-Za-z_$][\w$]*)?Error$/;

const UNCAUGHT = /^Uncaught (?:\(in promise\) )?/;

export function exceptionEvent(details: Protocol.Runtime.ExceptionDetails): Extract<EngineEvent, { type: 'pageError' }> {
  const { exception } = details;
  const printed = details.text.replace(UNCAUGHT, '');
  const described = exception === undefined
    ? [printed, ...(details.stackTrace?.callFrames ?? []).map(frameLine)].join('\n')
    : (exception.description ?? String(exception.value));
  const error = exception === undefined || exception.subtype === 'error';
  const lines = described.split('\n');
  const message = exception?.preview?.properties.find((property) => property.name === 'message' && property.type === 'string')?.value;
  const shortened = message?.length === 100 && message[50] === '…';
  const previewEnd = shortened ? message.slice(51) : (message ?? '');
  const end = exception === undefined ? printed : previewEnd;
  const frames = error ? lines.findIndex((line, index) => line.startsWith('    at ') && lines.slice(0, index).join('\n').endsWith(end)) : -1;
  const head = frames === -1 ? described : lines.slice(0, frames).join('\n');
  const bare = error && (head === exception?.className || BARE_ERROR_NAME.test(head));
  const own = exception?.preview?.properties.find((property) => property.name === 'name')?.value;
  const ownName = own !== undefined && own !== '' && (head === own || head.startsWith(`${own}: `)) ? own : undefined;
  const messageAt = message === undefined ? -1 : messageStart(head, message, shortened);
  const inheritedName = messageAt > 0 ? head.slice(0, messageAt) : undefined;
  const bareName = bare ? head : undefined;
  const shown = error ? (ownName ?? ERROR_NAME.exec(head)?.[1] ?? inheritedName ?? bareName) : undefined;
  const named = exception?.preview?.properties.find((property) => property.name === 'name' && property.type === 'string')?.value;
  const name = error && named === '' ? '' : shown;
  const whole = named !== undefined && !(named.length === 100 && named[50] === '…');
  const constructedName = whole && exception?.className !== undefined && exception.className !== 'Object' ? named : undefined;
  return {
    type: 'pageError',
    error: { name: name ?? constructedName ?? '', message: shown === undefined ? head : head.slice(shown.length + 2), stack: frames === -1 ? '' : described },
  };
}

function messageStart(head: string, message: string, shortened: boolean): number {
  if (shortened) return head.endsWith(message.slice(51)) ? head.indexOf(`: ${message.slice(0, 50)}`) : -1;
  return head.endsWith(`: ${message}`) ? head.length - message.length - 2 : -1;
}

function frameLine(frame: Protocol.Runtime.CallFrame): string {
  const line = position(frame.lineNumber);
  const column = position(frame.columnNumber);
  const at = `${frame.url}${line === undefined ? '' : `:${line}${column === undefined ? '' : `:${column}`}`}`;
  return frame.functionName === '' ? `    at ${at}` : `    at ${frame.functionName} (${at})`;
}
