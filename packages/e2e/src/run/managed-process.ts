import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { DEFAULT_SHUTDOWN_TIMEOUT_MS, DEFAULT_STARTUP_TIMEOUT_MS, type SpawnedCommand } from '../config/command.ts';
import type { NoticeLevel } from './events.ts';
import { errorMessage, InfrastructureError } from '@e2e-dev/core/lib/internal/errors';
import { SecretLedger, StreamRedactor, type SecretList } from '@e2e-dev/core/lib/internal/redact';
import { sleep } from '@e2e-dev/core/lib/internal/time';
import { printableUrl } from '@e2e-dev/core/lib/internal/urls';
import { processSecrets, processSecretsBeside } from '@e2e-dev/core/lib/run/secrecy';

const INHERITED_ENV = ['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'SystemRoot', 'COMSPEC'] as const;

const READY_POLL_MIN_MS = 25;
const READY_POLL_MAX_MS = 250;
const READY_PROBE_TIMEOUT_MS = 2_000;
const PROGRESS_NOTICE_MIN_MS = 5_000;
const OUTPUT_WINDOW_LINES = 20;
const OUTPUT_WINDOW_BYTES = 4_096;
const OUTPUT_SCAN_BYTES = 1_048_576;
const ENDED = '\uffff';
const CUT_SEQUENCE_SLACK = 1_024;
const READ_CHUNK_BYTES = 65_536;
const LINE_BREAK = /\r\n|\n|\r/;
const OUTPUT_OMITTED = '[startup output omitted]';
const OUTPUT_WITHHELD = '[startup output withheld: it holds a terminal sequence that could not be stripped]';
const REDACTED_ENV_MIN_LENGTH = 4;
const PLAIN_ENV_VALUE = /^(?:\d{1,5}|true|false|test|development|production)$/;

function childEnv(
  command: SpawnedCommand,
  source: NodeJS.ProcessEnv,
): { env: Record<string, string>; inherited: [string, string][] } {
  const fold = process.platform === 'win32' ? (name: string) => name.toUpperCase() : (name: string) => name;
  const patterns = (command.inheritEnv ?? []).map(fold);
  const names = new Set(patterns.filter((pattern) => !pattern.endsWith('*')));
  const prefixes = patterns.filter((pattern) => pattern.endsWith('*')).map((pattern) => pattern.slice(0, -1));
  const inherited = Object.entries(source).filter((entry): entry is [string, string] => {
    const name = fold(entry[0]);
    return entry[1] !== undefined && (names.has(name) || prefixes.some((prefix) => name.startsWith(prefix)));
  });
  const defaults = INHERITED_ENV.flatMap((key) => {
    const value = process.env[key];
    return value === undefined ? [] : [[key, value] as const];
  });
  const byName = new Map<string, readonly [string, string]>();
  for (const entry of [...defaults, ...inherited, ...Object.entries(command.env ?? {})]) byName.set(fold(entry[0]), entry);
  return { env: Object.fromEntries(byName.values()), inherited };
}

const live = new Set<ChildProcess>();

function signalProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (pid === undefined) return;
  try {
    if (process.platform !== 'win32') process.kill(-pid, signal);
    else child.kill(signal);
  } catch {
  }
}

function processGroupRunning(child: ChildProcess): boolean {
  if (process.platform === 'win32') return child.exitCode === null && child.signalCode === null;
  if (child.pid === undefined) return false;
  try {
    process.kill(-child.pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function killManagedProcessGroups(): void {
  for (const child of live) signalProcessGroup(child, 'SIGKILL');
}

const stopping = new Set<Promise<void>>();

export function trackStop(work: Promise<void>): void {
  stopping.add(work);
  const settled = (): void => void stopping.delete(work);
  void work.then(settled, settled);
}

export async function stopsSettled(): Promise<void> {
  while (stopping.size > 0) await Promise.allSettled(stopping);
}

interface ExitStatus {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

function describeExit(exit: ExitStatus): string {
  return exit.code === null ? `was terminated by ${exit.signal}` : `exited with code ${exit.code}`;
}

async function answers(url: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
  try {
    const timeout = AbortSignal.timeout(timeoutMs);
    const response = await fetch(url, { redirect: 'manual', signal: signal === undefined ? timeout : AbortSignal.any([timeout, signal]) });
    void response.body?.cancel().catch(() => undefined);
    return response.status >= 200 && response.status <= 499;
  } catch {
    return false;
  }
}

interface ManagedProcessHooks {
  readonly ci?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly notice?: ((message: string, level?: NoticeLevel) => void) | undefined;
  readonly unexpectedExit?: (cause: InfrastructureError) => void;
}

export class ManagedProcess {
  private child: ChildProcess | null = null;
  private stopping: Promise<void> | undefined;
  private watching = false;
  private envSecrets: SecretList = [];

  constructor(
    private readonly label: string,
    private readonly command: SpawnedCommand,
    private readonly projectRoot: string,
    private readonly readyUrl: string,
    private readonly hooks: ManagedProcessHooks = {},
  ) {}

  async start(signal?: AbortSignal, force?: AbortSignal): Promise<'reused' | void> {
    const aborted = (): boolean => signal?.aborted === true;
    if (aborted()) return;
    const { readyUrl } = this;
    const displayUrl = printableUrl(readyUrl);
    const startupTimeout = this.command.startupTimeout ?? DEFAULT_STARTUP_TIMEOUT_MS;
    const deadline = Date.now() + startupTimeout;
    const reuse = this.command.reuseExisting === true && this.hooks.ci !== true;
    if (this.command.reuseExisting === true && !reuse) {
      this.hooks.notice?.('reuseExisting is ignored in CI, starting the server', 'warning');
    }
    if (await answers(readyUrl, Math.min(READY_PROBE_TIMEOUT_MS, startupTimeout), signal)) {
      if (reuse) {
        this.hooks.notice?.(`reusing the process already serving ${displayUrl}`);
        return 'reused';
      }
      throw new InfrastructureError(
        'APP_ALREADY_RUNNING',
        `${displayUrl} already answered before ${this.label} started; ${
          this.hooks.ci === true
            ? 'stop that process (reuseExisting is ignored in CI)'
            : 'stop that process or set reuseExisting: true'
        }`,
      );
    }
    if (aborted()) return;
    const { env, inherited } = childEnv(this.command, this.hooks.env ?? process.env);
    const configured = Object.entries(this.command.env ?? {}).filter(([, value]) => !PLAIN_ENV_VALUE.test(value));
    this.envSecrets = [...inherited, ...configured].filter(([, value]) => value.length >= REDACTED_ENV_MIN_LENGTH);

    const logFd = this.openLog();
    const logOffset = logFd === undefined ? undefined : fs.fstatSync(logFd).size;
    let child: ChildProcess;
    try {
      child = spawn(this.command.executable, [...(this.command.args ?? [])], {
        cwd: path.resolve(this.projectRoot, this.command.cwd ?? '.'),
        env,
        detached: process.platform !== 'win32',
        stdio: logFd === undefined ? 'ignore' : ['ignore', logFd, logFd],
      });
    } catch (cause) {
      throw new InfrastructureError(
        'APP_UNREACHABLE',
        `${this.label} failed to start "${this.command.executable}": ${errorMessage(cause)}`,
        { cause },
      );
    } finally {
      if (logFd !== undefined) fs.closeSync(logFd);
    }
    this.child = child;
    live.add(child);
    let spawnError: Error | undefined;
    child.on('error', (error) => {
      spawnError = error;
    });
    let exit: ExitStatus | undefined;
    const exited = new Promise<void>((resolve) => {
      child.once('exit', (code, exitSignal) => {
        exit = { code, signal: exitSignal };
        resolve();
        const unexpected = this.watching;
        this.watching = false;
        if (unexpected) {
          this.hooks.unexpectedExit?.(this.unreachable(`${this.label} ${describeExit(exit)} after becoming ready`, logOffset));
        }
      });
    });

    const half = startupTimeout / 2;
    let noticed = half < PROGRESS_NOTICE_MIN_MS;
    let pollMs = READY_POLL_MIN_MS;
    for (;;) {
      if (aborted()) {
        await this.stop(force);
        return;
      }
      if (spawnError !== undefined) {
        throw new InfrastructureError(
          'APP_UNREACHABLE',
          `${this.label} failed to start: ${spawnError.message}`,
          { cause: spawnError },
        );
      }
      if (exit !== undefined) {
        throw this.unreachable(`${this.label} ${describeExit(exit)} before becoming ready`, logOffset);
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        await this.stop(force);
        throw this.unreachable(`${this.label} was not reachable at ${displayUrl} within ${startupTimeout} ms`, logOffset);
      }
      if (!noticed && remaining <= half) {
        noticed = true;
        const log = this.command.log === undefined ? '' : `; log: ${this.logDisplayPath()}`;
        this.hooks.notice?.(
          `${this.label} is still starting after ${Math.round((startupTimeout - remaining) / 1000)}s: waiting for ${displayUrl}${log}`,
        );
      }
      const untilHalf = noticed ? Number.POSITIVE_INFINITY : Math.max(READY_POLL_MIN_MS, remaining - half);
      if (await answers(readyUrl, Math.min(READY_PROBE_TIMEOUT_MS, remaining, untilHalf), signal)) {
        if (exit !== undefined || aborted()) continue;
        this.watching = true;
        return;
      }
      await Promise.race([
        sleep(Math.min(pollMs, untilHalf, Math.max(0, deadline - Date.now())), signal).catch(() => undefined),
        exited,
      ]);
      pollMs = Math.min(pollMs * 2, READY_POLL_MAX_MS);
    }
  }

  private unreachable(message: string, logOffset: number | undefined): InfrastructureError {
    if (logOffset === undefined) {
      return new InfrastructureError('APP_UNREACHABLE', `${message}\nset log on this server() to keep its output`);
    }
    const lines = this.outputSince(logOffset);
    const detail =
      lines.length === 0
        ? `no output in ${this.logDisplayPath()}`
        : `output in ${this.logDisplayPath()} since ${this.label} started:\n${lines.map((line) => `  ${line}`).join('\n')}`;
    return new InfrastructureError('APP_UNREACHABLE', `${message}\n${detail}`);
  }

  private outputSince(offset: number): string[] {
    let fd: number | undefined;
    try {
      fd = fs.openSync(this.logPath(), 'r');
      const end = fs.fstatSync(fd).size;
      const ledgers = this.quoteLedgers();
      const quote = new OutputQuote();
      let stripped: boolean;
      if (end - offset <= OUTPUT_SCAN_BYTES * 2) {
        stripped = readQuoted(fd, offset, end, ledgers, quote, 'whole');
      } else {
        stripped = readQuoted(fd, offset, offset + OUTPUT_SCAN_BYTES, ledgers, quote, 'head');
        quote.skip();
        stripped = readQuoted(fd, end - OUTPUT_SCAN_BYTES, end, ledgers, quote, 'tail') && stripped;
      }
      return stripped ? quote.finish() : [OUTPUT_WITHHELD];
    } catch {
      return [];
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  private quoteLedgers(): readonly SecretLedger[] {
    const all = new SecretLedger([...this.envSecrets, ...processSecrets.entries()], processSecretsBeside);
    const marked = this.envSecrets.filter(([, value]) => value.toLowerCase().includes('<secret:'));
    return marked.length === 0 ? [all] : [new SecretLedger(marked), all];
  }

  private logPath(): string {
    return path.resolve(this.projectRoot, this.command.log ?? '');
  }

  private logDisplayPath(): string {
    return path.relative(this.projectRoot, this.logPath());
  }

  private openLog(): number | undefined {
    if (this.command.log === undefined) return undefined;
    const logPath = this.logPath();
    try {
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      return fs.openSync(logPath, 'a');
    } catch (cause) {
      throw new InfrastructureError(
        'APP_UNREACHABLE',
        `${this.label} could not open its log file ${logPath}: ${cause instanceof Error ? cause.message : String(cause)}`,
        { cause },
      );
    }
  }

  async stop(force?: AbortSignal): Promise<void> {
    if (this.stopping !== undefined) return this.stopping;
    this.watching = false;
    const child = this.child;
    this.child = null;
    if (child === null) return;
    const stopped = this.terminate(child, force);
    this.stopping = stopped;
    trackStop(stopped);
    try {
      await stopped;
    } finally {
      if (this.stopping === stopped) this.stopping = undefined;
    }
  }

  private async terminate(child: ChildProcess, force?: AbortSignal): Promise<void> {
    if (child.pid === undefined) {
      live.delete(child);
      return;
    }

    const shutdownTimeout = this.command.shutdownTimeout ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
    signalProcessGroup(child, 'SIGTERM');
    const exited = child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve()
      : new Promise<void>((resolve) => child.once('exit', () => resolve()));
    const timer = new AbortController();
    const timedOut = sleep(shutdownTimeout, timer.signal).then(
      () => 'timeout' as const,
      () => 'exited' as const,
    );
    const forced = new Promise<'timeout'>((resolve) => {
      if (force === undefined) return;
      if (force.aborted) resolve('timeout');
      else force.addEventListener('abort', () => resolve('timeout'), { once: true, signal: timer.signal });
    });
    const groupExited = (async () => {
      while (processGroupRunning(child)) {
        const poll = sleep(25, timer.signal);
        await (child.exitCode === null && child.signalCode === null ? Promise.race([exited, poll]) : poll);
      }

      await exited;
    })().catch(() => undefined);
    const winner = await Promise.race([groupExited.then(() => 'exited' as const), timedOut, forced]);
    timer.abort();
    if (winner === 'timeout') {
      signalProcessGroup(child, 'SIGKILL');
      await exited.catch(() => undefined);
    }
    live.delete(child);
  }
}

function readQuoted(fd: number, from: number, to: number, ledgers: readonly SecretLedger[], quote: OutputQuote, part: 'whole' | 'head' | 'tail'): boolean {
  const decoder = new StringDecoder('utf8');
  const lines = new StrippedLines();
  const redactors = ledgers.map((ledger) => new StreamRedactor(ledger));
  const redact = (text: string): string => redactors.reduce((piece, redactor) => redactor.push(piece), text);
  const flush = (): string => redactors.reduce((piece, redactor) => redactor.push(piece) + redactor.flush(), '');
  const flushCut = (text: string): string => redactors.reduce((piece, redactor) => redactor.push(piece) + redactor.flushCut(), text);
  let unaligned: string | undefined = part === 'tail' ? '' : undefined;
  const take = (text: string, ended = false): void => {
    if (unaligned === undefined) {
      quote.push(redact(text));
      return;
    }
    unaligned += text;
    const start = alignedStart(ledgers, unaligned, ended);
    if (start === undefined) return;
    if (unaligned[start - 1] === '\n') quote.push('\n');
    const aligned = unaligned.slice(start);
    unaligned = undefined;
    quote.push(redact(aligned));
  };
  const buffer = Buffer.alloc(Math.max(Math.min(READ_CHUNK_BYTES, to - from), 0));
  for (let at = from; at < to; ) {
    const read = fs.readSync(fd, buffer, 0, Math.min(buffer.length, to - at), at);
    if (read === 0) break;
    at += read;
    take(lines.push(decoder.write(buffer.subarray(0, read))));
  }
  if (part === 'head') {
    quote.push(flushCut(lines.cut()));
    return !lines.unstripped;
  }
  take(lines.end(decoder.end()), true);
  if (unaligned === undefined) quote.push(flush());
  return !lines.unstripped;
}

function alignedStart(ledgers: readonly SecretLedger[], text: string, ended: boolean): number | undefined {
  let cut = 0;
  for (;;) {
    let next: number | undefined = cut;
    for (const ledger of ledgers) {
      next = alignedFor(ledger, text, next, ended);
      if (next === undefined) return undefined;
    }
    if (next === cut) return cut;
    cut = next;
  }
}

function alignedFor(ledger: SecretLedger, text: string, from: number, ended: boolean): number | undefined {
  const firstLine = text.indexOf('\n');
  if (firstLine === -1) return ended ? text.length : undefined;
  const sequenceEnd = cutSequenceEnd(text, firstLine);
  if (!ledger.spansLines) {
    const lineEnd = sequenceEnd > firstLine + 1 ? text.indexOf('\n', sequenceEnd - 1) : firstLine;
    if (lineEnd === -1) return ended ? text.length : undefined;
    const least = Math.max(from, lineEnd + 1);
    if (text[least - 1] === '\n') return least;
    const nextEnd = text.indexOf('\n', least);
    if (nextEnd !== -1) return nextEnd + 1;
    return ended ? text.length : undefined;
  }
  const cutSequence = Math.max(OSC_LONGEST, sequenceEnd);
  const reach = ledger.maxFormLength;
  const least = Math.max(from, ledger.reachFrom(text, reach + cutSequence));
  if (ended && least >= text.length) return text.length;
  const seen = ended ? text + ENDED.repeat(reach) : text;
  for (let span = Math.max(reach - 1, 1); ; span *= 2) {
    const end = least + span;
    const cut = ledger.holdFrom(seen.slice(0, end));
    if (cut >= least) return Math.min(cut, text.length);
    if (end >= seen.length) return undefined;
  }
}

function cutSequenceEnd(text: string, firstLine: number): number {
  const within = Math.max(firstLine, OSC_LONGEST);
  return Math.max(0, ...OSC_TERMINATORS.map((terminator) => {
    const at = text.indexOf(terminator);
    return at !== -1 && at < within ? at + terminator.length : 0;
  }));
}

const OSC_TERMINATORS = ['\u0007', '\u009c', '\u001b\\'];
const OSC_LONGEST = CUT_SEQUENCE_SLACK + 4;
const TERMINAL_CONTROL = new RegExp(
  `\\u001B\\][\\s\\S]{0,${String(CUT_SEQUENCE_SLACK)}}?(?:\\u0007|\\u001B\\\\|\\u009C)|[\\u001B\\u009B][[\\]()#;?]*(?:\\d{1,4}(?:[;:]\\d{0,4})*)?[\\dA-PR-TZcf-nq-uy=><~]`,
  'g',
);
// oxlint-disable-next-line no-control-regex -- the control characters are the point
const UNFINISHED_CONTROL = /[\u001B\u009B][[\]()#;?]*(?:\d{1,4}(?:[;:]\d{0,4})*)?$/;

class StrippedLines {
  private partial = '';
  unstripped = false;

  push(text: string): string {
    const joined = this.partial + text;
    const whole = joined.endsWith('\r') ? joined.length - 1 : joined.length;
    const release = releasable(joined, whole);
    this.partial = joined.slice(release);
    if (release === 0) return '';
    return `${this.strip(joined.slice(0, release - lineBreakBefore(joined, release)))}\n`;
  }

  cut(): string {
    const open = oscSpans(this.partial).find(([, end]) => end === Infinity)?.[0];
    const rest = this.strip((open === undefined ? this.partial : this.partial.slice(0, open)).replace(UNFINISHED_CONTROL, ''));
    this.partial = '';
    return rest;
  }

  end(text: string): string {
    const rest = this.strip(this.partial + text);
    this.partial = '';
    return rest;
  }

  private strip(text: string): string {
    if (!text.includes('\u001b') && !text.includes('\u009b')) return text.split(LINE_BREAK).join('\n');
    const plain = text.replace(TERMINAL_CONTROL, (sequence) => {
      if (sequence.startsWith('\u001b]') && !OSC_TERMINATORS.some((terminator) => sequence.endsWith(terminator))) this.unstripped = true;
      return '';
    });
    if (plain.includes('\u001b') || plain.includes('\u009b')) this.unstripped = true;
    return plain.split(LINE_BREAK).join('\n');
  }
}

function releasable(text: string, whole: number): number {
  let release = whole === 0 ? 0 : Math.max(text.lastIndexOf('\n', whole - 1), text.lastIndexOf('\r', whole - 1)) + 1;
  for (const [open, end] of oscSpans(text).toReversed()) {
    if (open < release && end > release) release = Math.max(text.lastIndexOf('\n', open - 1), text.lastIndexOf('\r', open - 1)) + 1;
  }
  return release;
}

function oscSpans(text: string): Array<readonly [number, number]> {
  const spans: Array<readonly [number, number]> = [];
  const terminatorEnd = terminatorEnds(text);
  for (let open = text.indexOf('\u001b]'); open !== -1; ) {
    const end = terminatorEnd(open + 2);
    if (end === -1) {
      if (text.length - open <= OSC_LONGEST) {
        spans.push([open, Infinity]);
        break;
      }
    } else if (end - open <= OSC_LONGEST) {
      spans.push([open, end]);
      open = text.indexOf('\u001b]', end);
      continue;
    }
    open = text.indexOf('\u001b]', open + 2);
  }
  return spans;
}

function terminatorEnds(text: string): (from: number) => number {
  const terminators = OSC_TERMINATORS.map((terminator) => ({ terminator, at: -2 }));
  return (from) => {
    let end = -1;
    for (const next of terminators) {
      if (next.at !== -1 && next.at < from) next.at = text.indexOf(next.terminator, from);
      if (next.at !== -1 && (end === -1 || next.at + next.terminator.length < end)) end = next.at + next.terminator.length;
    }
    return end;
  };
}

function lineBreakBefore(text: string, end: number): number {
  return text[end - 1] === '\n' && text[end - 2] === '\r' ? 2 : 1;
}

class OutputQuote {
  private line = '';
  private lineTooLong = false;
  private all: string[] | undefined = [];
  private allBytes = 0;
  private readonly head: string[] = [];
  private headBytes = 0;
  private headOpen = true;
  private tail: string[] = [];
  private tailBytes = 0;

  push(text: string): void {
    text.split(LINE_BREAK).forEach((part, index) => {
      if (index > 0) this.endLine();
      if (this.lineTooLong) return;
      this.line += part;
      if (this.line.length > OUTPUT_WINDOW_BYTES * 2 && this.line.trimEnd().length > OUTPUT_WINDOW_BYTES * 2) {
        this.line = '';
        this.lineTooLong = true;
      }
    });
  }

  skip(): void {
    this.line = '';
    this.lineTooLong = true;
  }

  finish(): string[] {
    this.endLine(false);
    if (this.all === undefined) return [...this.head, OUTPUT_OMITTED, ...this.tail];
    return this.all.length <= OUTPUT_WINDOW_LINES * 2
      ? this.all
      : [...this.all.slice(0, OUTPUT_WINDOW_LINES), OUTPUT_OMITTED, ...this.all.slice(-OUTPUT_WINDOW_LINES)];
  }

  private endLine(broken = true): void {
    const line = this.lineTooLong ? undefined : this.line.trimEnd();
    this.line = '';
    this.lineTooLong = false;
    if (line === '') return;
    const bytes = line === undefined ? Number.POSITIVE_INFINITY : quotedBytes(line, broken);
    this.allBytes += bytes;
    if (this.all !== undefined) {
      if (line !== undefined && this.allBytes <= OUTPUT_WINDOW_BYTES * 2) this.all.push(line);
      else this.all = undefined;
    }
    if (this.headOpen && line !== undefined && this.head.length < OUTPUT_WINDOW_LINES && this.headBytes + bytes <= OUTPUT_WINDOW_BYTES) {
      this.head.push(line);
      this.headBytes += bytes;
      return;
    }
    this.headOpen = false;
    if (line === undefined) {
      this.tail = [];
      this.tailBytes = 0;
      return;
    }
    this.tail.push(line);
    this.tailBytes += bytes;
    while (this.tail.length > OUTPUT_WINDOW_LINES || this.tailBytes > OUTPUT_WINDOW_BYTES) {
      this.tailBytes -= quotedBytes(this.tail.shift() ?? '');
    }
  }
}

function quotedBytes(line: string, broken = true): number {
  return Buffer.byteLength(line) + (broken ? 1 : 0);
}
