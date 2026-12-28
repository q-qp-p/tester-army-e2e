export interface TapeOptions {
  out: string;
  width: number;
  height: number;
  fontSize: number;
  hold: number;
}

interface CommandTape extends TapeOptions {
  command: string;
  timeout: number;
}

const QUOTES = ['"', "'", '`'];

export function quoted(text: string): string | undefined {
  if (/[\r\n]/.test(text)) return undefined;
  const quote = QUOTES.find((candidate) => !text.includes(candidate));
  return quote === undefined ? undefined : `${quote}${text}${quote}`;
}

function shellWord(argument: string): string {
  return /^[\w@%+=:,./-]+$/.test(argument) ? argument : `'${argument.replaceAll("'", `'\\''`)}'`;
}

export function shellLine(argv: readonly string[]): string {
  return argv.length === 1 ? (argv[0] ?? '') : argv.map(shellWord).join(' ');
}

function settings(options: TapeOptions): string[] {
  const out = quoted(options.out);
  if (out === undefined) throw new Error(`cannot quote the output path ${options.out}`);
  return [
    `Output ${out}`,
    'Set Shell bash',
    `Set FontSize ${options.fontSize}`,
    `Set Width ${options.width}`,
    `Set Height ${options.height}`,
    'Set Padding 24',
    'Set TypingSpeed 15ms',
  ];
}

export function commandTape(options: CommandTape): string {
  const command = quoted(options.command);
  if (command === undefined) {
    throw new Error('the command spans lines or uses all of ", \', and `: put it in a script, or write the keys with --tape');
  }
  return [...settings(options), `Type ${command}`, 'Enter', `Wait@${options.timeout}s`, `Sleep ${options.hold}s`, ''].join('\n');
}

export function keysTape(options: TapeOptions, body: string): string {
  const own = body.split(/\r?\n/).find((line) => /^\s*(Output|Set\s+(Shell|Width|Height|FontSize))\b/.test(line));
  if (own !== undefined) throw new Error(`the tape sets "${own.trim()}", which record-terminal owns: remove the line`);
  return [...settings(options), body.trimEnd(), `Sleep ${options.hold}s`, ''].join('\n');
}
