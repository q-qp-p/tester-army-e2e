import { compileFunction } from 'node:vm';
import type { Protocol } from 'devtools-protocol';
import { TestError, validateJsonValue } from '@e2e-dev/core/engine';
import type { Session } from '@e2e-dev/dom/cdp';

export class EvaluateError extends Error {}

export function checkJsonArgument(arg: unknown, caller: string): void {
  validateJsonValue(arg, `${caller} argument`);
}

export async function callForPlainData(
  session: Session,
  call: { readonly objectId: string; readonly source: string; readonly leading?: readonly Protocol.Runtime.CallArgument[]; readonly arg: unknown; readonly userGesture?: boolean },
): Promise<unknown> {
  const { result, exceptionDetails } = await session.send('Runtime.callFunctionOn', {
    objectId: call.objectId,
    functionDeclaration: `async function (...args) { return (${plainData.toString()})(await (${settle.toString()})(() => (${call.source})(...args))); }`,
    arguments: [...(call.leading ?? []), call.arg === undefined ? {} : { value: call.arg }],
    returnByValue: true,
    awaitPromise: true,
    ...(call.userGesture === true ? { userGesture: true } : {}),
  });
  if (exceptionDetails !== undefined) throw new EvaluateError(describeException(exceptionDetails));
  return result.unserializableValue === undefined ? result.value : Number(result.unserializableValue);
}

export function functionSource(fn: (...args: never[]) => unknown, caller: string): string {
  if (typeof fn !== 'function') throw new TestError('INVALID_ARGUMENT', `${caller} takes a function`);
  const source = fn.toString();
  if (compiles(source)) return source;
  const method = source.replace(/^(async\s+)?(\*\s*)?/, (_match, async: string | undefined, star: string | undefined) => `${async ?? ''}function ${star ?? ''}`);
  if (compiles(method)) return method;
  throw new TestError('INVALID_ARGUMENT', `${caller}: its function cannot be sent as source text; pass an arrow function or a function expression`);
}

function compiles(source: string): boolean {
  try {
    compileFunction(`(${source})`);
    return true;
  } catch {
    return false;
  }
}

export function describeException(details: Protocol.Runtime.ExceptionDetails): string {
  const { exception } = details;
  if (typeof exception?.value === 'string') return exception.value;
  if (exception?.description !== undefined) return exception.description.split('\n')[0] ?? details.text;
  return exception?.value === undefined ? details.text : `${details.text} ${String(exception.value)}`;
}

async function settle(run: () => unknown): Promise<unknown> {
  try {
    return await run();
  } catch (cause) {
    let message = 'the function threw a value that cannot be printed';
    try {
      const own: unknown = (cause as { message?: unknown } | null | undefined)?.message;
      message = cause instanceof Error || typeof own !== 'string' ? String(cause) : own;
    } catch {
    }
    // oxlint-disable-next-line typescript/only-throw-error -- CDP reports a thrown string by value, so describeException reads the whole message
    throw message;
  }
}

export function plainData(value: unknown): unknown {
  const holders = new Set<object>();
  const plain = (item: unknown, depth: number): unknown => {
    if (typeof item === 'function' || typeof item === 'symbol') return undefined;
    if (typeof item === 'bigint') return item.toString();
    if (typeof item !== 'object' || item === null) return item;
    if (item instanceof Date) return item.toJSON();
    if (holders.has(item) || depth > 32) return undefined;
    holders.add(item);
    try {
      if (Array.isArray(item)) return item.map((entry) => plain(entry, depth + 1) ?? null);
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(item)) {
        let entry: unknown;
        try {
          entry = plain((item as Record<string, unknown>)[key], depth + 1);
        } catch {
        }
        if (entry !== undefined) Object.defineProperty(out, key, { value: entry, enumerable: true, writable: true, configurable: true });
      }
      return out;
    } finally {
      holders.delete(item);
    }
  };
  return plain(value, 0);
}
