import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { performOnNode, type ActionContext } from '../../src/actions.ts';
import { Budget } from '../../src/budget.ts';
import type { DevTools } from '../../src/devtools.ts';
import type { AppWindow } from '../../src/windows.ts';

const made: string[] = [];

afterEach(() => {
  for (const directory of made.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** setInputFiles on a node, with no window: the paths are checked before the page is touched. */
function upload(paths: readonly string[]): Promise<void> {
  const projectRoot = mkdtempSync(path.join(tmpdir(), 'e2e-electron-actions-'));
  made.push(projectRoot);
  const budget = { operation: {}, waits: {} } as unknown as Budget;
  return performOnNode({ projectRoot } as ActionContext, {} as AppWindow, 1, { kind: 'setInputFiles', paths }, budget);
}

describe('setInputFiles', () => {
  it('refuses a path the file system cannot read as the test\'s argument, as a missing file', async () => {
    await expect(upload(['missing.txt'])).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(/no file at/) });
    // ENAMETOOLONG on macOS and Linux; Windows reads a long name as missing.
    await expect(upload(['x'.repeat(300)])).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});

/**
 * The page-side calls setInputFilePayloads makes on node 1, a file input
 * that takes every check, with the arguments of each `setFiles` or
 * `clearFiles` call.
 */
async function attachCalls(files: number): Promise<unknown[][]> {
  const calls: unknown[][] = [];
  const answers: Record<string, unknown> = { isFileInput: true, checkFileInput: { ok: true }, takesFiles: { ok: true } };
  const devtools = { callOn: async (_page: unknown, _id: number, op: string, ...args: unknown[]) => {
    if (op === 'setFiles' || op === 'clearFiles') calls.push([op, ...args.slice(op === 'setFiles' ? 1 : 0)]);
    return answers[op];
  } } as unknown as DevTools;
  const window = { page: { session: { send: async () => ({ nodes: [] }) } } } as unknown as AppWindow;
  const budget = new Budget({ timeoutMs: 1000, signal: new AbortController().signal } as unknown as ConstructorParameters<typeof Budget>[0], 'setInputFiles');
  const payloads = Array.from({ length: files }, (_, at) => ({ name: `f${at}.txt`, mimeType: 'text/plain', buffer: Buffer.from('x') }));
  await performOnNode({ devtools, projectRoot: '/' } as unknown as ActionContext, window, 1, { kind: 'setInputFilePayloads', files: payloads }, budget);
  return calls;
}

describe('setInputFilePayloads', () => {
  it('asks the input the test named to still be in the document when it sets or clears its files', async () => {
    expect(await attachCalls(1)).toEqual([['setFiles', true]]);
    expect(await attachCalls(0)).toEqual([['clearFiles', true]]);
  });
});
