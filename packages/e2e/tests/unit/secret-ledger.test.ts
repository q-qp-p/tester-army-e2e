import { describe, expect, it } from 'vitest';
import { SecretLedger, StreamRedactor } from '@e2e-dev/core/lib/internal/redact';
import { redactResult, textResult } from '../../src/session-tools/tools.ts';

describe('SecretLedger', () => {
  it('redacts values registered after the redact function was handed out', () => {
    const ledger = new SecretLedger([['member', 'hunter2']]);
    const redact = ledger.redact;
    expect(redact('pw is hunter2')).toBe('pw is <secret:member>');
    ledger.register('totp', '123456');
    expect(redact('code 123456 for hunter2')).toBe('code <secret:totp> for <secret:member>');
  });

  it('keeps redacting earlier values after a name rotates', () => {
    const ledger = new SecretLedger();
    ledger.register('totp', '111111');
    ledger.register('totp', '222222');
    expect(ledger.redact('first 111111 then 222222')).toBe(
      'first <secret:totp> then <secret:totp>',
    );
  });

  it('substitutes longer values first, so nested secrets are not half-rewritten', () => {
    const ledger = new SecretLedger([
      ['short', 'abc'],
      ['long', 'abcdef'],
    ]);
    expect(ledger.redact('abcdef abc')).toBe('<secret:long> <secret:short>');
  });

  it('leaves part of a value alone, so ordinary words are not rewritten', () => {
    const ledger = new SecretLedger([['account', 'customer-83910']]);
    expect(ledger.redact('the customer opened customer-83910')).toBe('the customer opened <secret:account>');
  });

  it('redacts the value JSON-escaped and URL-encoded', () => {
    const value = 'p@ss "w\\rd" & <x>';
    const ledger = new SecretLedger([['member', value]]);
    expect(ledger.redact(JSON.stringify({ value }))).toBe('{"value":"<secret:member>"}');
    expect(ledger.redact(`/login?pw=${encodeURIComponent(value)}`)).toBe('/login?pw=<secret:member>');
    expect(ledger.redact(new URLSearchParams({ pw: value }).toString())).toBe('pw=<secret:member>');
    expect(ledger.redact(`/reset/${encodeURI(value)}/done`)).toBe('/reset/<secret:member>/done');
  });

  it('redacts a value no regular expression could hold', () => {
    const value = `${'-'.repeat(100_000)}end`;
    expect(new SecretLedger([['long', value]]).redact(`a ${value} b`)).toBe('a <secret:long> b');
  });
});

describe('markers', () => {
  it('leaves a marker whole when another value is a substring of it, or of the word secret', () => {
    const ledger = new SecretLedger([
      ['long', 'longvalue'],
      ['word', 'secret'],
      ['apiKey', 'api'],
      ['k', 'Key'],
    ]);
    const once = ledger.redact('longvalue api Key secret');
    expect(once).toBe('<secret:long> <secret:apiKey> <secret:k> <secret:word>');
    expect(ledger.redact(once)).toBe(once);
  });

  it('cuts out only the markers of names it knows, so a marker-shaped span holding a raw value is still redacted', () => {
    const ledger = new SecretLedger([['apiKey', 'sk-1234']]);
    expect(ledger.redact('<secret:sk-1234> <secret:other>')).toBe('<secret:<secret:apiKey>> <secret:other>');
  });

  it('keeps the MCP call boundary from rewriting what observe already redacted', () => {
    const ledger = new SecretLedger([['apiKey', 'api']]);
    const observed = textResult('#n3 textbox "Token" value="<secret:apiKey>"');
    expect(redactResult(observed, ledger.redact)).toEqual(observed);
  });
});

describe('StreamRedactor', () => {
  const secret = 'synthetic-stream-secret-2718';
  const ledger = (): SecretLedger => new SecretLedger([['token', secret]]);

  it('passes finished lines through at once and holds an unfinished one, so a value split across writes is redacted', () => {
    const stream = new StreamRedactor(ledger());
    expect(stream.push('hello\r\ntoken synthetic-stream-')).toBe('hello\r\n');
    expect(stream.push('secret-2718 leaked\n')).toBe('token <secret:token> leaked\n');
    expect(stream.push(`last ${secret}`)).toBe('');
    expect(stream.flush()).toBe('last <secret:token>');
  });

  it('releases an unfinished line past its limit instead of holding it without end', () => {
    const stream = new StreamRedactor(ledger());
    expect(stream.push('x'.repeat(65_537))).toBe('x'.repeat(65_537));
    expect(stream.flush()).toBe('');
  });

  it('holds nothing when no value is registered', () => {
    const stream = new StreamRedactor(new SecretLedger());
    expect(stream.push('partial')).toBe('partial');
    expect(stream.flush()).toBe('');
  });

  it('decodes bytes as UTF-8, so a character split across two writes still completes a value', () => {
    const stream = new StreamRedactor(new SecretLedger([['pay', 'pay€2718secret']]));
    const bytes = Buffer.from('token pay€2718secret leaked\n', 'utf8');
    const mid = Buffer.byteLength('token pay') + 1;
    expect(stream.push(bytes.subarray(0, mid)) + stream.push(bytes.subarray(mid))).toBe('token <secret:pay> leaked\n');
  });

  it('releases an unfinished character on flush and before a string write', () => {
    const stream = new StreamRedactor(new SecretLedger());
    expect(stream.push(Buffer.from([0xc3])) + stream.push('X') + stream.push(Buffer.from([0xa9])) + stream.flush()).toBe('�X�');
  });
});
