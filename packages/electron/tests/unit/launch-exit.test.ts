import { ChildProcess, spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { AppProcess } from '../../src/app-process.ts';
import { withBudget } from '../../src/budget.ts';
import { DialogRouter } from '../../src/dialogs.ts';
import { resolveOptions } from '../../src/options.ts';
import { Windows } from '../../src/windows.ts';

const thrown = ['Error: boom', ...Array.from({ length: 10 }, (_, frame) => `    at frame${frame} (main.cjs:${frame + 1}:1)`)].join('\n');

vi.mock('node:child_process', async (original) => ({ ...(await original<typeof import('node:child_process')>()), spawn: vi.fn() }));

it.each([
  { timeoutMs: 3_000, closeAfterMs: 250, written: 'license failure', message: /exit code 3[\s\S]*license failure$/ },
  { timeoutMs: 3_000, closeAfterMs: 600, written: '1\n2\n3\n4\n5\n6\n7\n8\n9\n10\nlicense failure', message: /exit code 3[\s\S]*:\n1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n\(unfinished last line of 15 characters not shown\)$/ },
  { timeoutMs: 400, closeAfterMs: 600, written: 'license failure', message: /exit code 3[\s\S]*:\n\(unfinished last line of 15 characters not shown\)$/ },
  { timeoutMs: 3_000, closeAfterMs: 250, written: 'Error: boom\n    at frame0 (main.cjs:1:1)\nError: boom\n', message: /exit code 3[\s\S]*:\nError: boom\nat frame0 \(main\.cjs:1:1\)\nError: boom$/ },
  {
    timeoutMs: 3_000,
    closeAfterMs: 250,
    written: `App threw an error during load\n${thrown}\nA JavaScript error occurred in the main process\nUncaught Exception:\n${thrown}\n`,
    message: /exit code 3[\s\S]*\nA JavaScript error occurred in the main process\nUncaught Exception:\nError: boom\nat frame0 \(main\.cjs:1:1\)\n[\s\S]*\nat frame9 \(main\.cjs:10:1\)$/,
  },
])('reports an early exit when stderr closes after $closeAfterMs ms with a $timeoutMs ms launch budget', async ({ timeoutMs, closeAfterMs, written, message }) => {
  vi.useFakeTimers();
  try {
    const stderr = new PassThrough();
    const child = Object.assign(new ChildProcess(), { stderr, stdio: [null, null, stderr, new PassThrough(), new PassThrough()] });
    vi.mocked(spawn).mockReturnValueOnce(child);
    const app = new AppProcess(resolveOptions({}), new Windows(), new DialogRouter());
    const setup = { executable: 'electron', projectRoot: '.', app: {}, env: {}, userDataDir: '.', events: { log: () => undefined, navigated: () => undefined, versions: () => undefined } };
    const call = { signal: new AbortController().signal, timeoutMs, origin: 'test' } as const;
    const opening = withBudget(call, 'app.open', (budget) => app.launch(setup, call, budget));
    const failure = opening.catch((cause: unknown) => cause);
    stderr.write(written);
    child.emit('exit', 3, null);
    await vi.advanceTimersByTimeAsync(closeAfterMs);
    stderr.end();
    expect(await failure).toMatchObject({ code: 'INVALID_STATE', message: expect.stringMatching(message) });
  } finally {
    vi.useRealTimers();
  }
});
