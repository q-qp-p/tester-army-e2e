import { StringDecoder } from 'node:string_decoder';

export function createRedactor(secrets: Iterable<readonly [string, string]>): (text: string) => string {
  const markers = new Map<string, string>();
  const forms = new Map<string, string>();
  for (const [name, value] of secrets) {
    if (value === '') continue;
    const marker = `<secret:${name}>`;
    markers.set(marker, marker);
    for (const form of writtenForms(value)) if (!forms.has(form)) forms.set(form, marker);
  }
  const replacements = [
    ...[...markers].toSorted(([a], [b]) => b.length - a.length),
    ...[...forms].toSorted(([a], [b]) => b.length - a.length),
  ];
  return (text) => {
    let pieces = [text];
    for (const [form, marker] of replacements) {
      if (!text.includes(form)) continue;
      pieces = pieces.flatMap((piece, index) =>
        index % 2 === 1 ? [piece] : piece.split(form).flatMap((plain, part) => (part === 0 ? [plain] : [marker, plain])));
    }
    return pieces.length === 1 ? text : pieces.join('');
  };
}

function writtenForms(value: string): ReadonlySet<string> {
  const wellFormed = Buffer.from(value).toString();
  return new Set([
    value,
    JSON.stringify(value).slice(1, -1),
    encodeURIComponent(wellFormed),
    encodeURI(wellFormed),
    new URLSearchParams([['', value]]).toString().slice(1),
  ]);
}

/** An append-only list of secret names and values. */
export type SecretList = readonly (readonly [string, string])[];

/** Values a ledger redacts without holding them; see `SecretLedger`. */
export interface SecretsBeside {
  /** Moves whenever `values` or `providerKeys` would return a different set. */
  readonly revision: number;
  values(): SecretList;
  /** The keys the run's model providers and agents sign in with, which are not secrets of the app. */
  providerKeys(): SecretList;
}

const NOTHING_BESIDE: SecretsBeside = { revision: 0, values: () => [], providerKeys: () => [] };

/**
 * The attempt's registered secret values and their redactor, in one owner.
 *
 * Static credential passwords are known up front; a provider-backed value
 * exists only once the resolver produces it at fill time. Registration
 * invalidates the memoized redactor, so every consumer holding `redact`
 * replaces a value from the moment it exists. Matching is exact: the value as
 * written, JSON-escaped, or URL-encoded.
 */
export class SecretLedger {
  private readonly values: [string, string][] = [];
  private compiled: { readonly redact: (text: string) => string; readonly forms: readonly string[] } | undefined;
  private besideRevision = -1;

  /**
   * `beside` names values the ledger redacts and does not hold: what other
   * owners in the process share (`run/secrecy.ts`). They are read again
   * whenever its revision moves, so a value is redacted from the moment it is
   * shared and no longer once its owner is gone. `entries` stays the
   * ledger's own.
   */
  constructor(
    initial: Iterable<readonly [string, string]> = [],
    private readonly beside: SecretsBeside = NOTHING_BESIDE,
  ) {
    for (const [name, value] of initial) this.register(name, value);
  }

  /** Registers one resolved value, and says whether it was new; earlier values for the name keep redacting. */
  register(name: string, value: string): boolean {
    if (this.values.some(([n, v]) => n === name && v === value)) return false;
    this.values.push([name, value]);
    this.compiled = undefined;
    return true;
  }

  /** Whether this ledger or a session beside it holds an app secret value. */
  get hasAppSecrets(): boolean {
    return [...this.values, ...this.beside.values()].some(([, value]) => value !== '');
  }

  /** Whether the ledger redacts anything at all: its own values, the ones beside it, or a provider key. */
  get redactsAnything(): boolean {
    return this.hasAppSecrets || this.beside.providerKeys().length > 0;
  }

  private compile(): { readonly redact: (text: string) => string; readonly forms: readonly string[] } {
    const { revision } = this.beside;
    if (this.compiled === undefined || revision !== this.besideRevision) {
      this.besideRevision = revision;
      const all = [...this.values, ...this.beside.values(), ...this.beside.providerKeys()];
      const forms = new Set<string>();
      for (const [, value] of all) {
        if (value !== '') for (const form of writtenForms(value)) forms.add(form);
      }
      this.compiled = { redact: createRedactor(all), forms: [...forms] };
    }
    return this.compiled;
  }

  /** Checks the literal output, including text inside known markers that redact deliberately skips. */
  containsSecret(text: string): boolean {
    return this.compile().forms.some((form) => text.includes(form));
  }

  /** Bound so it can be handed out as a plain function. */
  readonly redact = (text: string): string => this.compile().redact(text);

  /** Every registered name and value, in registration order. */
  entries(): SecretList {
    return this.values.map(([name, value]) => [name, value] as const);
  }
}

const MAX_HELD_LINE_CHARS = 65_536;

export class StreamRedactor {
  private readonly decoder = new StringDecoder('utf8');
  private held = '';

  constructor(private readonly ledger: Pick<SecretLedger, 'redact' | 'redactsAnything'>) {}

  push(chunk: string | Uint8Array): string {
    if (chunk.length === 0) return '';
    const text = this.held + (typeof chunk === 'string' ? this.decoder.end() + chunk : this.decoder.write(chunk));
    const lineEnd = Math.max(text.lastIndexOf('\n'), text.lastIndexOf('\r')) + 1;
    const whole = !this.ledger.redactsAnything || text.length - lineEnd > MAX_HELD_LINE_CHARS;
    const cut = whole ? text.length : lineEnd;
    this.held = text.slice(cut);
    return this.ledger.redact(text.slice(0, cut));
  }

  flush(): string {
    const text = this.held + this.decoder.end();
    this.held = '';
    return this.ledger.redact(text);
  }
}
