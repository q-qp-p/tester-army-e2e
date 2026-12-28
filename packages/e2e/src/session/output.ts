import { StringDecoder } from 'node:string_decoder';
import { StreamRedactor, type SecretLedger } from '@e2e-dev/core/lib/internal/redact';

export type OutputStream = 'stdout' | 'stderr';

export type OutputSink = (text: string, callback?: () => void) => boolean;

export class SessionOutput {
  private readonly decoders: Readonly<Record<OutputStream, StringDecoder>> = {
    stdout: new StringDecoder('utf8'),
    stderr: new StringDecoder('utf8'),
  };
  private readonly redactor: StreamRedactor;
  private calls = 0;
  private atLineStart = true;

  constructor(
    private readonly sink: OutputSink,
    ledger: SecretLedger,
  ) {
    this.redactor = new StreamRedactor(ledger);
  }

  write(stream: OutputStream, chunk: string | Uint8Array, callback?: () => void): boolean {
    const text = typeof chunk === 'string' ? chunk : this.decoders[stream].write(chunk);
    return this.emit(this.redactor.push(text), callback);
  }

  log(line: string): void {
    this.emit(`${this.atLineStart ? '' : '\n'}${line}\n`);
  }

  report(line: string): void {
    this.write('stderr', `${this.atLineStart ? '' : '\n'}${line}\n`);
  }

  trackWork(work: Promise<unknown>): void {
    this.calls += 1;
    void work.then(
      () => this.finishCall(),
      () => this.finishCall(),
    );
  }

  async duringCall<T>(call: () => Promise<T>): Promise<T> {
    this.calls += 1;
    try {
      return await call();
    } finally {
      this.finishCall();
    }
  }

  private finishCall(): void {
    this.calls -= 1;
    if (this.calls === 0) this.emit(this.redactor.flush());
  }

  end(): void {
    this.write('stdout', this.decoders.stdout.end());
    this.write('stderr', this.decoders.stderr.end());
    this.emit(this.redactor.flush());
  }

  private emit(text: string, callback?: () => void): boolean {
    if (text === '') {
      if (callback !== undefined) process.nextTick(callback);
      return true;
    }
    this.atLineStart = text.endsWith('\n');
    return this.sink(text, callback);
  }
}

export function redirectProcessOutput(
  output: SessionOutput,
  options: { readonly forwardDrain?: boolean } = {},
): () => void {
  const stdout = process.stdout;
  const stderr = process.stderr;
  // oxlint-disable-next-line typescript/unbound-method -- kept only to put the streams' own write back, never called here
  const [origStdout, origStderr] = [stdout.write, stderr.write];
  let drainPending = false;
  const forwardDrain = (): void => {
    drainPending = false;
    stdout.emit('drain');
  };
  for (const [stream, name] of [
    [stdout, 'stdout'],
    [stderr, 'stderr'],
  ] as const) {
    stream.write = ((chunk: string | Uint8Array, encoding?: BufferEncoding | (() => void), callback?: () => void): boolean => {
      const done = typeof encoding === 'function' ? encoding : callback;
      const text = typeof chunk === 'string' && typeof encoding === 'string' ? Buffer.from(chunk, encoding) : chunk;
      const accepted = output.write(name, text, done);
      if (options.forwardDrain === true && !accepted && stream === stdout && !drainPending) {
        drainPending = true;
        stderr.once('drain', forwardDrain);
      }
      return accepted;
    });
  }
  return () => {
    stdout.write = origStdout;
    stderr.write = origStderr;
    if (drainPending) stderr.off('drain', forwardDrain);
    drainPending = false;
  };
}
