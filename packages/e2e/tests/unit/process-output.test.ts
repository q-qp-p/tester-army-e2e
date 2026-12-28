import { AsyncLocalStorage } from 'node:async_hooks';
import { describe, expect, it, vi } from 'vitest';
import { SecretLedger } from '@e2e-dev/core/lib/internal/redact';
import { realmSlot } from '@e2e-dev/core/lib/internal/realm-slot';
import { claimProcessOutput, openAlternateScreen, RunnerOutput, uncaptured, writtenChunk, type OutputStream } from '../../src/run/process-output.ts';

const TOKEN = 'runner-output-token-1';

function withFreshRouting(body: (printed: string[]) => void): void {
  const slot = realmSlot<unknown>('e2e.process-output.routing.v1');
  const previous = slot.get(process);
  const streams = [['stdout', process.stdout], ['stderr', process.stderr]] as const;
  const saved = streams.map(([, stream]) => ({ stream, write: stream.write, tty: Object.getOwnPropertyDescriptor(stream, 'isTTY') }));
  const printed: string[] = [];
  try {
    slot.delete(process);
    for (const [name, stream] of streams) {
      stream.write = ((chunk: string | Uint8Array, encoding?: BufferEncoding | (() => void), callback?: () => void): boolean => {
        printed.push(`${name}: ${Buffer.from(writtenChunk(chunk, encoding)).toString()}`);
        (typeof encoding === 'function' ? encoding : callback)?.();
        return true;
      }) as typeof stream.write;
      Object.defineProperty(stream, 'isTTY', { value: true, configurable: true });
    }
    body(printed);
  } finally {
    for (const { stream, write, tty } of saved) {
      stream.write = write;
      if (tty === undefined) Reflect.deleteProperty(stream, 'isTTY');
      else Object.defineProperty(stream, 'isTTY', tty);
    }
    if (previous === undefined) slot.delete(process);
    else slot.set(process, previous);
  }
}

it('redacts process output once the runner claims it', () => {
  withFreshRouting((printed) => {
    const secrets = new SecretLedger();
    secrets.register('apiToken', TOKEN);
    const claimed = claimProcessOutput(secrets);
    const shown: string[] = [];
    claimed.showThrough({ show: (_stream, text) => shown.push(text), showHanded: () => {}, end: () => {} });
    process.stdout.write(`token: ${TOKEN}\n`);
    claimed.end();
    expect(shown).toEqual(['token: <secret:apiToken>\n']);
    expect(printed.join('')).not.toContain(TOKEN);
  });
});

it('holds terminal output while the alternate screen is open and replays it after', () => {
  withFreshRouting((printed) => {
    claimProcessOutput(new SecretLedger());
    process.stdout.write('before the viewer\n');
    expect(printed).toEqual(['stdout: before the viewer\n']);

    const screen = openAlternateScreen('stdout');
    const entered = ['stdout: before the viewer\n', 'stdout: \u001b[?1049h\u001b[?25l'];
    try {
      process.stdout.write('while viewing\n');
      uncaptured(() => process.stderr.write('error while viewing\n'));
      expect([...printed]).toEqual(entered);
    } finally {
      screen.close();
    }
    expect(printed).toEqual([...entered, 'stdout: \u001b[?1049l\u001b[?25h', 'stdout: while viewing\n', 'stderr: error while viewing\n']);
  });
});

function output() {
  const ledger = new SecretLedger();
  const terminal: Record<OutputStream, string[]> = { stdout: [], stderr: [] };
  const write = (stream: OutputStream) => (text: string | Uint8Array, callback?: () => void): boolean => {
    terminal[stream].push(Buffer.from(text).toString());
    callback?.();
    return true;
  };
  const out = new RunnerOutput({ stdout: write('stdout'), stderr: write('stderr') }, ledger);
  return { out, ledger, stdout: () => terminal.stdout.join(''), stderr: () => terminal.stderr.join('') };
}

describe('RunnerOutput', () => {
  it('redacts a value split across writes, and releases an unfinished line at the end', () => {
    const { out, ledger, stdout } = output();
    ledger.register('apiToken', TOKEN);
    out.write('stdout', `split: ${TOKEN.slice(0, 8)}`);
    out.write('stdout', `${TOKEN.slice(8)}\nno newline: ${TOKEN}`);
    expect(stdout()).toBe('split: <secret:apiToken>\n');
    out.end();
    expect(stdout()).toBe('split: <secret:apiToken>\nno newline: <secret:apiToken>');
  });

  it('shows output through a view while one is attached, releases its unfinished lines to it on detach, and fires every callback', async () => {
    const { out, ledger, stdout } = output();
    ledger.register('apiToken', TOKEN);
    const shown: string[] = [];
    out.showThrough({
      show: (stream, text) => shown.push(`${stream}:${text}`),
      showHanded: (stream, text) => shown.push(`handed ${stream}:${text}`),
      end: () => shown.push('end'),
    });
    let called = 0;
    out.write('stderr', `reporter: ${TOKEN}\n`, () => (called += 1));
    out.write('stdout', `unfinished ${TOKEN}`, () => (called += 1));
    out.printLine('a line of the runner');
    out.passThrough(() => out.write('stdout', `handed ${TOKEN}\n`, () => (called += 1)));
    out.showThrough(undefined);
    out.write('stdout', 'after\n', () => (called += 1));
    await new Promise((resolve) => process.nextTick(resolve));
    expect(shown).toEqual([
      'stderr:reporter: <secret:apiToken>\n',
      'stdout:a line of the runner\n',
      'handed stdout:handed <secret:apiToken>\n',
      'stdout:unfinished <secret:apiToken>',
      'end',
    ]);
    expect(stdout()).toBe('after\n');
    expect(called).toBe(4);
  });

  it('prints the unfinished lines of a config load on stderr before a reporter is attached', async () => {
    const { out, ledger, stdout, stderr } = output();
    ledger.register('apiToken', TOKEN);
    const load = out.whileLoadingConfig(async () => {
      out.write('stdout', 'partial out;');
      out.write('stderr', `partial err ${TOKEN}`);
      throw new Error('config failed');
    });
    await expect(load).rejects.toThrow('config failed');
    const shown: string[] = [];
    out.showThrough({ show: (_stream, text) => shown.push(text), showHanded: () => {}, end: () => {} });
    out.end();
    expect(stderr()).toBe('partial out;partial err <secret:apiToken>');
    expect(stdout()).toBe('');
    expect(shown).toEqual([]);
  });

  it('keeps how each output passes where two outputs nest', () => {
    const first = output();
    const second = output();
    const shown: string[] = [];
    first.out.showThrough({ show: (_stream, text) => shown.push(`shown ${text}`), showHanded: (_stream, text) => shown.push(`handed ${text}`), end: () => {} });
    second.out.asDocument(() => first.out.write('stdout', 'beside the second\n'));
    first.out.passThrough(() =>
      second.out.asDocument(() => {
        first.out.write('stdout', 'to the first\n');
        second.out.write('stdout', 'to the second\n');
      }),
    );
    first.out.write('stdout', 'outside\n');
    expect(shown).toEqual(['shown beside the second\n', 'handed to the first\n', 'shown outside\n']);
    expect(first.stdout()).toBe('');
    expect(second.stdout()).toBe('to the second\n');
  });

  it('enters no async-local store of its own, which Node 22 would copy into every promise from then on', () => {
    const run = vi.spyOn(AsyncLocalStorage.prototype, 'run');
    try {
      const pass = (): void => {
        const { out } = output();
        out.passThrough(() => out.asPrinted(() => out.asWritten(() => out.asDocument(() => out.captured(() => out.write('stdout', 'x\n'))))));
      };
      pass();
      const stores = new Set(run.mock.contexts).size;
      pass();
      pass();
      expect(new Set(run.mock.contexts).size).toBe(stores);
    } finally {
      run.mockRestore();
    }
  });
});
