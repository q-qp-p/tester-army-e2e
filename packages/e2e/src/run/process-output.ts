import { StreamRedactor, type SecretLedger } from '@e2e-dev/core/lib/internal/redact';
import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks';
import { writeSync } from 'node:fs';
import { realmSlot } from '@e2e-dev/core/lib/internal/realm-slot';
import { inHeldTestToolCall } from './worker/held-test-tool-scope.ts';

export type OutputStream = 'stdout' | 'stderr';

/** Writes text to one stream of the terminal; the callback fires once the stream took it. Answers false while the stream is backed up, like `Writable.write`. */
export type TerminalWrite = (text: string | Uint8Array, callback?: () => void) => boolean;

type BufferedWrite = {
  readonly stream: OutputStream;
  readonly text: string | Uint8Array;
};

type AlternateScreen = {
  readonly write: TerminalWrite;
  readonly close: () => void;
};

export function writtenChunk(chunk: string | Uint8Array, encoding: unknown): string | Uint8Array {
  return typeof chunk === 'string' && typeof encoding === 'string' && Buffer.isEncoding(encoding) ? Buffer.from(chunk, encoding) : chunk;
}

interface OutputRouting {
  readonly scope: AsyncLocalStorage<RunnerOutput | null>;
  readonly terminal: Record<OutputStream, TerminalWrite>;
  readonly direct: Record<OutputStream, TerminalWrite>;
  readonly dispatchers: Partial<Record<OutputStream, typeof process.stdout.write>>;
  process: RunnerOutput | undefined;
  held?: BufferedWrite[] | undefined;
}

const routingSlot = realmSlot<OutputRouting>('e2e.process-output.routing.v1');

function routing(): OutputRouting {
  const streams = { stdout: process.stdout, stderr: process.stderr } as const;
  const existing = routingSlot.get(process);
  const state: OutputRouting = existing ?? {
    scope: new AsyncLocalStorage(),
    terminal: {} as Record<OutputStream, TerminalWrite>,
    direct: {} as Record<OutputStream, TerminalWrite>,
    dispatchers: {},
    process: undefined,
  };
  const { direct } = state;

  for (const name of ['stdout', 'stderr'] as const) {
    if (streams[name].write === state.dispatchers[name]) continue;

    const forward = streams[name].write.bind(streams[name]) as (chunk: string | Uint8Array, encoding?: BufferEncoding | (() => void), callback?: () => void) => boolean;
    direct[name] = (text, callback) => {
      const done = callback === undefined ? undefined : AsyncResource.bind(callback);
      return state.scope.run(null, () => forward(text, done));
    };

    state.terminal[name] = (text, callback) => {
      if (state.held === undefined || streams[name].isTTY !== true) {
        return direct[name](text, callback);
      }

      state.held.push({ stream: name, text: typeof text === 'string' ? text : Buffer.from(text) });
      if (callback !== undefined) {
        process.nextTick(callback);
      }
      return true;
    };
    const dispatch = ((chunk: string | Uint8Array, encoding?: BufferEncoding | (() => void), callback?: () => void): boolean => {
      const done = typeof encoding === 'function' ? encoding : callback;

      if (inHeldTestToolCall()) {
        if (done !== undefined) {
          process.nextTick(done);
        }

        return true;
      }

      const context = state.scope.getStore();
      const output = context === null ? undefined : context ?? state.process;
      if (output === undefined && (state.held === undefined || streams[name].isTTY !== true)) return forward(chunk, encoding, callback);
      const text = writtenChunk(chunk, encoding);
      return output === undefined ? state.terminal[name](text, done) : output.write(name, text, done);
    }) as typeof process.stdout.write;
    state.dispatchers[name] = dispatch;
    streams[name].write = dispatch;
  }

  if (existing === undefined) routingSlot.set(process, state);
  return state;
}

export function openAlternateScreen(stream: OutputStream): AlternateScreen {
  const state = routing();
  const { direct } = state;
  const write = direct[stream];
  const held: BufferedWrite[] = [];
  const leave = '\u001b[?1049l\u001b[?25h';
  const restore = (): void => {
    writeSync(process[stream].fd, leave);
  };
  const close = (): void => {
    write(leave);
    state.held = undefined;
    process.off('exit', restore);

    for (const { stream: destination, text } of held) {
      direct[destination](text);
    }
  };

  state.held = held;
  process.once('exit', restore);
  write('\u001b[?1049h\u001b[?25l');

  return { write, close };
}

export function claimProcessOutput(ledger: SecretLedger): RunnerOutput {
  const state = routing();
  state.process ??= new RunnerOutput(state.terminal, ledger);
  return state.process;
}

export async function withProcessOutput<T>(ledger: SecretLedger, run: (output: RunnerOutput) => Promise<T>): Promise<T> {
  const state = routing();
  const output = new RunnerOutput(state.terminal, ledger);
  try {
    return await state.scope.run(output, () => run(output));
  } finally {
    output.end();
  }
}

export function writeTerminal(stream: OutputStream, text: string): void {
  const terminal = routingSlot.get(process)?.terminal;
  if (terminal === undefined) process[stream].write(text);
  else terminal[stream](text);
}

export function uncaptured<T>(hook: () => T): T {
  const state = routingSlot.get(process);
  return state === undefined ? hook() : state.scope.run(null, hook);
}

/** Where runner output goes instead of the terminal while a run hands it to its reporters. */
export interface OutputView {
  /** Prints redacted text from `stream`. */
  show(stream: OutputStream, text: string): void;
  /** Prints redacted text a reporter wrote while it was handed output, which must not be handed back to it. */
  showHanded(stream: OutputStream, text: string): void;
  /** Prints what `show` left unfinished; nothing more follows. */
  end(): void;
}

type Passing = 'redacted' | 'printed' | 'written' | 'document' | false;

const passings = new AsyncLocalStorage<ReadonlyMap<RunnerOutput, Passing>>();

/**
 * The runner process's user output, on its way to the terminal or, while
 * the list reporter shows it, through the reporter, which prints it above
 * its live window instead of letting it land inside.
 */
export class RunnerOutput {
  private readonly redactors: Readonly<Record<OutputStream, StreamRedactor>>;
  private readonly passRedactors: Readonly<Record<OutputStream, StreamRedactor>>;
  private readonly printRedactors: Readonly<Record<OutputStream, StreamRedactor>>;
  private view: OutputView | undefined;
  private stdoutTo: OutputStream = 'stdout';
  private viewStdoutTo: OutputStream = 'stdout';
  private loadingConfig = false;
  constructor(
    private readonly terminal: Readonly<Record<OutputStream, TerminalWrite>>,
    ledger: SecretLedger,
  ) {
    this.redactors = { stdout: new StreamRedactor(ledger), stderr: new StreamRedactor(ledger) };
    this.passRedactors = { stdout: new StreamRedactor(ledger), stderr: new StreamRedactor(ledger) };
    this.printRedactors = { stdout: new StreamRedactor(ledger), stderr: new StreamRedactor(ledger) };
  }

  /**
   * One write of user code to `stream`, redacted: an unfinished line waits
   * for its end, or for `end`. Answers what the terminal did.
   */
  write(stream: OutputStream, chunk: string | Uint8Array, callback?: () => void): boolean {
    const passing = passings.getStore()?.get(this);
    if (passing === 'redacted') return this.handed(stream, this.passRedactors[stream].push(chunk), callback);
    if (passing === 'printed') return this.reporterPrint(stream, this.printRedactors[stream].push(chunk), callback);
    if (passing === 'document') return this.terminal[stream](chunk, callback);
    if (passing === 'written') return this.reporterPrint(stream, chunk, callback);
    return this.emit(stream, this.redactors[stream].push(chunk), callback);
  }

  /**
   * Passes what is printed to `view` from now on, or to the terminal again
   * when undefined. What the previous view was given is released to it
   * first, unfinished lines included, and that view ended.
   */
  showThrough(view: OutputView | undefined): void {
    if (this.view !== undefined) {
      this.release();
      this.view.end();
    }
    this.view = view;
  }

  /**
   * Runs `hook`, a reporter being handed output, so that what it writes,
   * and what the work it starts writes, even after the run or in the next
   * `--watch` run, is redacted and shown: by the
   * view's `showHanded`, which never hands it back to the reporter, or on
   * the terminal without a view.
   */
  passThrough<T>(hook: () => T): T {
    return this.passingAs('redacted', hook);
  }

  /**
   * Runs `hook`, an interactive reporter showing the run, so that what it
   * writes, and what the timers it starts write, reaches the terminal as
   * written: it prints what the runner already redacted. Its stdout is on
   * stderr once the run reserved stdout.
   */
  asWritten<T>(hook: () => T): T {
    return this.passingAs('written', hook);
  }

  /**
   * Runs `hook`, a reporter printing its summary, so that what it writes
   * reaches the terminal redacted, on the stream it wrote to: a reporter of
   * your own can print a document to stdout. On stderr once the run
   * reserved stdout.
   */
  asPrinted<T>(hook: () => T): T {
    return this.passingAs('printed', hook);
  }

  /** Runs `hook`, the reporter that prints the run's document, so that what it writes to stdout is the only thing there. */
  asDocument<T>(hook: () => T): T {
    return this.passingAs('document', hook);
  }

  /** Runs `hook`, the runner's own write inside `passThrough`, captured and redacted like any other. */
  captured<T>(hook: () => T): T {
    return this.passingAs(false, hook);
  }

  /** Prints what user code writes to stdout on stderr from now on: during a run stdout holds only what a reporter prints there. */
  leaveStdout(): void {
    this.stdoutTo = 'stderr';
  }

  /**
   * Runs `load`, a config load, printing what it writes to stdout on stderr:
   * stdout may belong to the document of a reporter the config names.
   */
  async whileLoadingConfig<T>(load: () => Promise<T>): Promise<T> {
    this.loadingConfig = true;
    try {
      return await load();
    } finally {
      this.emit('stdout', this.redactors.stdout.flush());
      this.emit('stderr', this.redactors.stderr.flush());
      this.loadingConfig = false;
    }
  }

  /** Leaves stdout to the run's document (`--reporter json`): from now on only `asDocument` writes there, and every other reporter's stdout is on stderr too. */
  reserveStdout(): void {
    this.stdoutTo = 'stderr';
    this.viewStdoutTo = 'stderr';
  }

  /** Whether the run reserved stdout for its document. */
  get stdoutReserved(): boolean {
    return this.viewStdoutTo === 'stderr';
  }

  /**
   * Prints a line of the runner's own, such as a pause without a terminal,
   * as its other output: to the reporters as an `output` event, which an
   * interactive one shows under `runner`, or to the terminal, on stderr
   * during a run.
   */
  printLine(line: string): void {
    this.emit('stdout', `${line}\n`);
  }

  /**
   * Prints already redacted output to the terminal, past the view: the
   * runner handed it to the reporters itself, and none shows it.
   */
  print(stream: OutputStream, text: string): void {
    this.toTerminal(stream, text);
  }

  /** Releases what is still held, redacted, to the terminal. Later writes stay redacted. */
  end(): void {
    this.showThrough(undefined);
    this.release();
  }

  /**
   * Ends the output as `end` does, then resolves once the terminal's streams
   * wrote everything handed to them: what a process waits for before
   * `process.exit`, which drops what a piped stream still queues. A `write`
   * through the claimed stream would not wait: its callback fires once the
   * text is redacted.
   */
  async drain(): Promise<void> {
    this.end();
    await Promise.all((['stdout', 'stderr'] as const).map((stream) => new Promise<void>((resolve) => void this.terminal[stream]('', resolve))));
  }

  private passingAs<T>(passing: Passing, hook: () => T): T {
    return passings.run(new Map(passings.getStore()).set(this, passing), hook);
  }

  private release(): void {
    this.emit('stdout', this.redactors.stdout.flush());
    this.emit('stderr', this.redactors.stderr.flush());
    this.handed('stdout', this.passRedactors.stdout.flush());
    this.handed('stderr', this.passRedactors.stderr.flush());
    this.reporterPrint('stdout', this.printRedactors.stdout.flush());
    this.reporterPrint('stderr', this.printRedactors.stderr.flush());
  }

  private reporterPrint(stream: OutputStream, chunk: string | Uint8Array, callback?: () => void): boolean {
    if (chunk.length > 0) return this.terminal[stream === 'stdout' ? this.viewStdoutTo : stream](chunk, callback);
    if (callback !== undefined) process.nextTick(callback);
    return true;
  }

  private toTerminal(stream: OutputStream, text: string, callback?: () => void): boolean {
    if (text !== '') return this.terminal[stream === 'stdout' && !this.loadingConfig ? this.stdoutTo : 'stderr'](text, callback);
    if (callback !== undefined) process.nextTick(callback);
    return true;
  }

  private handed(stream: OutputStream, text: string, callback?: () => void): boolean {
    if (text === '' || this.view === undefined) return this.toTerminal(stream, text, callback);
    this.view.showHanded(stream, text);
    if (callback !== undefined) process.nextTick(callback);
    return true;
  }

  private emit(stream: OutputStream, text: string, callback?: () => void): boolean {
    if (text === '' || this.view !== undefined) {
      if (text !== '') this.view?.show(stream, text);
      if (callback !== undefined) process.nextTick(callback);
      return true;
    }
    return this.toTerminal(stream, text, callback);
  }
}
