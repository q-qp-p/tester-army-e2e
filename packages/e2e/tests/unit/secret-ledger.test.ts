/** The attempt secret ledger: live registration and rotation-safe redaction. */

import { inspect } from 'node:util';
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
});

describe('encoded forms', () => {
  const ledger = new SecretLedger([['member', 'p@ss "w\\rd" & <x>']]);

  it('redacts the value as a JSON string body, once and twice quoted', () => {
    const once = JSON.stringify({ value: 'p@ss "w\\rd" & <x>' });
    expect(ledger.redact(once)).toBe('{"value":"<secret:member>"}');
    const twice = JSON.stringify({ text: once });
    expect(ledger.redact(twice)).toBe(JSON.stringify({ text: '{"value":"<secret:member>"}' }));
  });

  it('redacts the value URL-encoded as a query component and as a form body', () => {
    expect(ledger.redact(`/login?pw=${encodeURIComponent('p@ss "w\\rd" & <x>')}`)).toBe('/login?pw=<secret:member>');
    expect(ledger.redact(new URLSearchParams({ pw: 'p@ss "w\\rd" & <x>' }).toString())).toBe('pw=<secret:member>');
  });

  it('redacts the value HTML-escaped', () => {
    expect(ledger.redact('<input value="p@ss &quot;w\\rd&quot; &amp; &lt;x&gt;">')).toBe(
      '<input value="<secret:member>">',
    );
  });

  it('adds no forms for a value every encoding leaves alone', () => {
    expect(new SecretLedger([['plain', 'hunter2']]).redact('hunter2 hunter2')).toBe(
      '<secret:plain> <secret:plain>',
    );
  });

  it('redacts percent-encoding in lower-case hex, as some servers spell it', () => {
    const path = new SecretLedger([['path', 'a/b c?d']]);
    expect(path.redact('q=a%2fb%20c%3fd')).toBe('q=<secret:path>');
    expect(path.redact('q=a%2Fb+c%3Fd')).toBe('q=<secret:path>');
  });

  it('redacts numeric character references: decimal, zero-padded, hex in either case, and &apos;', () => {
    const quoted = new SecretLedger([['quoted', "it's <ok>"]]);
    expect(quoted.redact('it&#39;s &#60;ok&#62;')).toBe('<secret:quoted>');
    expect(quoted.redact('it&#039;s &lt;ok&gt;')).toBe('<secret:quoted>');
    expect(quoted.redact('it&#x27;s &#x3c;ok&#x3E;')).toBe('<secret:quoted>');
    expect(quoted.redact('it&apos;s &lt;ok&gt;')).toBe('<secret:quoted>');
  });

  it('redacts a value as util.inspect prints it, once and inside a JSON string', () => {
    for (const secret of ['pa\'ss"wo`rd123', 'abc\x07defgh', 'abc\x7fdef\x9fgh', 'tab\tand\vfeed']) {
      const password = new SecretLedger([['pw', secret]]);
      const printed = inspect({ pw: secret, [secret]: 1 });
      expect(printed).not.toContain(secret);
      expect(password.redact(printed)).toBe("{ pw: '<secret:pw>', '<secret:pw>': 1 }");
      expect(password.redact(JSON.stringify({ message: printed }))).not.toMatch(/pa|abc|tab/);
    }
  });

  it('redacts a long multi-line value that util.inspect continues over lines, at any depth', () => {
    const pem = `-----BEGIN PRIVATE KEY-----\n${'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC'.repeat(3)}\n${'x'.repeat(70)}\n-----END PRIVATE KEY-----`;
    const key = new SecretLedger([['key', pem]]);
    for (const value of [{ pem }, { deep: { deeper: [{ pem }] } }, [`'${pem}`], [`'"${pem}`]]) {
      const printed = inspect(value, { depth: 8 });
      expect(printed).toContain(' +\n');
      for (const text of [printed, JSON.stringify({ stdout: printed })]) {
        const redacted = key.redact(text);
        expect(redacted).toContain('<secret:key>');
        expect(redacted).not.toMatch(/BEGIN|MIIE|xxxx|END/);
      }
    }
    // 70 levels of nesting indent the continued lines by more than any fixed width would allow for.
    let nested: unknown = { pem };
    for (let level = 0; level < 70; level += 1) nested = { nested };
    const deep = inspect(nested, { depth: Infinity });
    expect(deep).toMatch(/ \+\n {140,}'/);
    expect(key.redact(deep)).not.toMatch(/BEGIN|MIIE|xxxx|END/);
    // Written a few characters at a time, a stream releases nothing of it either.
    let wide: unknown = { pem };
    for (let level = 0; level < 400; level += 1) wide = { wide };
    const written = `before ${inspect(wide, { depth: Infinity })} after`;
    for (const size of [1, 7, 4096]) {
      const stream = new StreamRedactor(key);
      let out = '';
      for (let at = 0; at < written.length; at += size) out += stream.push(written.slice(at, at + size));
      expect(out + stream.flush()).toBe(key.redact(written));
    }
    // Spaces that continue no string are passed on, not kept until the end.
    const spaces = new StreamRedactor(key);
    let passed = 0;
    for (let piece = 0; piece < 50; piece += 1) passed += spaces.push(' '.repeat(4096)).length;
    expect(50 * 4096 - passed).toBeLessThan(key.maxFormLength);
    // Nor are the spaces after a ` +` and a line break that end no string.
    const sum = new StreamRedactor(key);
    passed = sum.push('total = a +\n').length;
    for (let piece = 0; piece < 50; piece += 1) passed += sum.push(' '.repeat(4096)).length;
    expect(50 * 4096 - passed).toBeLessThan(key.maxFormLength);
  });

  it('redacts \\uXXXX JSON escapes in either hex case, once and twice quoted', () => {
    const quoted = new SecretLedger([['quoted', "it's <ok>"]]);
    expect(quoted.redact('{"v":"it\\u0027s \\u003cok\\u003E"}')).toBe('{"v":"<secret:quoted>"}');
    const inner = '{"v":"it\\u0027s \\u003cok\\u003e"}';
    expect(quoted.redact(JSON.stringify({ t: inner }))).toBe(JSON.stringify({ t: '{"v":"<secret:quoted>"}' }));
  });

  it('redacts a double quote doubled, as CSV writes it inside a quoted field', () => {
    const quoted = new SecretLedger([['quoted', 'pa"ss,word']]);
    expect(quoted.redact('id,key\n1,"pa""ss,word"\n')).toBe('id,key\n1,"<secret:quoted>"\n');
    expect(new SecretLedger([['lead', '"quoted']]).redact('"""quoted"')).toBe('"<secret:lead>"');
  });

  it('redacts a slash escaped the way PHP writes JSON', () => {
    expect(new SecretLedger([['path', 'a/b/c']]).redact('{"p":"a\\/b\\/c"}')).toBe('{"p":"<secret:path>"}');
  });

  it('measures the longest spelling a registered value can take', () => {
    expect(new SecretLedger().maxFormLength).toBe(0);
    expect(new SecretLedger([['plain', 'hunter2']]).maxFormLength).toBe(7);
    expect(new SecretLedger([['quoted', 'a"b']]).maxFormLength).toBe(1 + '\\\\u0022'.length + 1);
  });
});

describe('case-transformed forms', () => {
  const hex = 'Tok-9f3aC0DeB1e7';

  it('redacts the value upper-cased, lower-cased, and capitalized, as CSS text-transform renders it', () => {
    const ledger = new SecretLedger([['token', hex]]);
    expect(ledger.redact(`plain ${hex}`)).toBe('plain <secret:token>');
    expect(ledger.redact(`upper ${hex.toUpperCase()}`)).toBe('upper <secret:token>');
    expect(ledger.redact(`lower ${hex.toLowerCase()}`)).toBe('lower <secret:token>');
    expect(ledger.redact('capitalized Tok-9f3ac0deb1e7')).toBe('capitalized <secret:token>');
  });

  it('redacts full Unicode case mappings, locale-specific ones, and a sigma lower-cased at the end of a word', () => {
    const ledger = new SecretLedger([
      ['german', 'straße-ǆungla'],
      ['turkish', 'kilit-sifre'],
      ['greek', 'ΚΛΕΙΔΙΣ-77'],
    ]);
    expect(ledger.redact('STRASSE-ǄUNGLA Strasse-ǅungla')).toBe('<secret:german> <secret:german>');
    expect(ledger.redact('KİLİT-SİFRE')).toBe('<secret:turkish>');
    expect(ledger.redact('κλειδις-77 κλειδισ-77 Κλειδις-77 κλειδι-77')).toBe(
      '<secret:greek> <secret:greek> <secret:greek> κλειδι-77',
    );
  });

  it('redacts a case variant in its encoded spellings', () => {
    const ledger = new SecretLedger([['accent', 'café-crème-42']]);
    expect(ledger.redact('CAF&#201;-CR&#xC8;ME-42')).toBe('<secret:accent>');
    expect(ledger.redact('{"v":"CAF\\u00C9-CR\\u00c8ME-42"}')).toBe('{"v":"<secret:accent>"}');
  });

  it('leaves text that differs in more than case alone', () => {
    const ledger = new SecretLedger([['token', hex]]);
    expect(ledger.redact('TOK-9F3AC0DEB1E8 tok 9f3ac0deb1e7')).toBe('TOK-9F3AC0DEB1E8 tok 9f3ac0deb1e7');
  });
});

describe('whitespace-normalized forms', () => {
  const note = 'first line 4417\nsecond  line\tQx';

  it('redacts a multi-line value with each whitespace run collapsed to one space, as a text reader shows it', () => {
    const ledger = new SecretLedger([['note', note]]);
    expect(ledger.redact(`<pre>${note}</pre>`)).toBe('<pre><secret:note></pre>');
    expect(ledger.redact('text "first line 4417 second line Qx"')).toBe('text "<secret:note>"');
    expect(ledger.redact(JSON.stringify({ actual: 'first line 4417 second line Qx' }))).toBe('{"actual":"<secret:note>"}');
    expect(ledger.redact(JSON.stringify({ actual: note }))).toBe('{"actual":"<secret:note>"}');
  });

  it('matches one Unicode whitespace character, and the space in its encoded spellings, for a run', () => {
    const ledger = new SecretLedger([['phrase', 'correct horse battery']]);
    expect(ledger.redact('correct horse battery')).toBe('<secret:phrase>');
    expect(ledger.redact('?q=correct+horse%20battery')).toBe('?q=<secret:phrase>');
    expect(ledger.redact('correct horse\nbattery')).toBe('<secret:phrase>');
  });

  it('redacts a value with leading or trailing whitespace trimmed, and keeps the edge whitespace the text has', () => {
    const ledger = new SecretLedger([['padded', '  padded-secret-99\n']]);
    expect(ledger.redact('value: padded-secret-99.')).toBe('value: <secret:padded>.');
    expect(ledger.redact('x  padded-secret-99\ny')).toBe('x<secret:padded>y');
  });

  it('adds no trimmed form shorter than the shortest secret, so it cannot take ordinary text', () => {
    const ledger = new SecretLedger([['short', '     ab']]);
    expect(ledger.redact('ab cab')).toBe('ab cab');
    expect(ledger.redact('x     ab')).toBe('x<secret:short>');
  });

  it('matches a run shortened to any length down to one character, spelled as written or encoded', () => {
    const ledger = new SecretLedger([['block', 'row-one-11\r\n\r\nrow-two-22']]);
    expect(ledger.redact('row-one-11\n\nrow-two-22')).toBe('<secret:block>');
    expect(ledger.redact('row-one-11\nrow-two-22')).toBe('<secret:block>');
    expect(ledger.redact('{"v":"row-one-11\\r\\n\\r\\nrow-two-22"}')).toBe('{"v":"<secret:block>"}');
  });

  it('leaves whitespace runs the value does not have, and a value whose words are glued together', () => {
    const ledger = new SecretLedger([['phrase', 'correct horse battery']]);
    expect(ledger.redact('correct  horse battery correcthorse battery')).toBe('correct  horse battery correcthorse battery');
  });

  it('holds a value whose whitespace a line break can stand for across lines of a stream', () => {
    const stream = new StreamRedactor(new SecretLedger([['phrase', 'correct horse battery']]));
    const first = stream.push('said correct\n');
    expect(first).toBe('');
    expect(first + stream.push('horse battery\n') + stream.flush()).toBe('said <secret:phrase>\n');
  });
});

describe('near misses', () => {
  it.each([
    ['letters', 'abcdefghijklmnopqrstuvwxyzABCDEFG'],
    ['whitespace runs', Array.from({ length: 13 }, (_, index) => `w${index}`).join(' ')],
    ['accented letters', 'é'.repeat(31)],
  ])('rejects text one character short of a long value made of %s in one pass', (_kind, value) => {
    const ledger = new SecretLedger([['long', value]]);
    const nearMiss = `${value.slice(0, -1)}!`;
    const started = performance.now();
    expect(ledger.redact(nearMiss)).toBe(nearMiss);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe('path forms', () => {
  const ledger = new SecretLedger([['member', 'p@ss word']]);

  it('redacts the value as encodeURI spells it in a path', () => {
    expect(ledger.redact('/reset/p@ss%20word/done')).toBe('/reset/<secret:member>/done');
  });
});

describe('markers', () => {
  it('redacts twice as it redacts once: a marker it wrote is never read again', () => {
    const ledger = new SecretLedger([['apiKey', 'api']]);
    const once = ledger.redact('key api set');
    expect(once).toBe('key <secret:apiKey> set');
    expect(ledger.redact(once)).toBe(once);
  });

  it('leaves a marker whole when another value is a substring of it, or of the word secret', () => {
    const ledger = new SecretLedger([
      ['long', 'longvalue'],
      ['word', 'secret'],
      ['apiKey', 'api'],
      ['k', 'Key'],
    ]);
    expect(ledger.redact('longvalue api Key secret')).toBe('<secret:long> <secret:apiKey> <secret:k> <secret:word>');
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

describe('redactCut', () => {
  const SECRET = 'cut-secret-Kq7ZrT2mWx9pLd4sNv8bHc3jFg6yQa1eUo5iRk0tYw2zXn7uM';

  it('rewrites the leading part of a value the cut stopped inside, down to 8 characters', () => {
    const ledger = new SecretLedger([['apiKey', SECRET]]);
    for (const kept of [59, 40, 8]) {
      const cut = `receipt ${SECRET.slice(0, kept)}`;
      expect(ledger.redact(cut)).toBe(cut);
      expect(ledger.redactCut(cut)).toBe('receipt <secret:apiKey>');
    }
  });

  it('leaves a leading part shorter than the minimum as it is, so plain text is not taken for one', () => {
    const ledger = new SecretLedger([['long', 'ovl-secret-AbCdEfGhIjKlMnOpQrStUvWxYz']]);
    for (const text of ['name-co', 'name-control-o', 'text ovl-sec']) expect(ledger.redactCut(text)).toBe(text);
  });

  it('still rewrites whole values, and the fragment after the last one, down to half of a short value', () => {
    const ledger = new SecretLedger([['member', 'hunter2']]);
    expect(ledger.redactCut('hunter2 then hunter2 then hunt')).toBe('<secret:member> then <secret:member> then <secret:member>');
    expect(ledger.redactCut('hunter2 then hun')).toBe('<secret:member> then hun');
    expect(ledger.redactCut('hunter2hunt')).toBe('<secret:member><secret:member>');
  });

  it('leaves a cut plain value, a fragment not at the end, and a text ending in a marker as they are', () => {
    const ledger = new SecretLedger([['member', 'hunter2']]);
    expect(ledger.redactCut('plain-control-plain-control-pla')).toBe('plain-control-plain-control-pla');
    expect(ledger.redactCut('hunt the snark')).toBe('hunt the snark');
    expect(ledger.redactCut('pw hunter2')).toBe('pw <secret:member>');
    expect(ledger.redactCut('pw <secret:member>')).toBe('pw <secret:member>');
  });

  it('rewrites the longest fragment any value leaves at the end', () => {
    const ledger = new SecretLedger([
      ['short', 'ab-xyz'],
      ['long', 'cab-long-value'],
    ]);
    expect(ledger.redactCut('text cab-long')).toBe('text <secret:long>');
    expect(ledger.redactCut('text ab-')).toBe('text <secret:short>');
  });

  it('rewrites the cut part of a value that starts with another value, or that a whole value runs into, as one marker', () => {
    const prefixed = new SecretLedger([
      ['short', 'abcdef12'],
      ['long', 'abcdef12-XYZ-long'],
    ]);
    expect(prefixed.redactCut('pw abcdef12-XY')).toBe('pw <secret:long>');
    expect(prefixed.redactCut('pw abcdef12 abcdef12-XY')).toBe('pw <secret:short> <secret:long>');
    const chained = new SecretLedger([
      ['first', 'abc123xyz'],
      ['second', 'xyz-tail-value'],
    ]);
    expect(chained.redactCut('pw abc123xyz-tai')).toBe('pw <secret:second>');
  });

  it('rewrites a cut part shown in another case, as a CSS text-transform shows it', () => {
    const ledger = new SecretLedger([['apiKey', SECRET]]);
    expect(ledger.redactCut(`receipt ${SECRET.slice(0, 59).toUpperCase()}`)).toBe('receipt <secret:apiKey>');
    expect(ledger.redactCut(`receipt ${SECRET.slice(0, 8).toLowerCase()}`)).toBe('receipt <secret:apiKey>');
    expect(ledger.redactCut('receipt CUT-SEC')).toBe('receipt CUT-SEC');
  });

  describe.each([
    ['a line break', '\n'],
    ['a tab', '\t'],
    ['a CRLF', '\r\n'],
    ['a no-break space', ' '],
    ['repeated spaces', '   '],
  ])('a value with %s, cut after the engine collapsed it', (_kind, separator) => {
    const lead = 'leadqzrtmwxplkdsnvbhcjfg';
    const tail = 'tailyqaeuoirktywzxnumbvcxzlkjhgfdsapoiuytrewqmnbvcxzlkj';
    const ledger = new SecretLedger([['multi', `${lead}${separator}${tail}`]]);

    it.each([
      ['in the second part', `${lead} ${tail.slice(0, 14)}`],
      ['on the collapsed space', `${lead} `],
      ['in the first part', lead.slice(0, 10)],
    ])('rewrites the part left when the cut falls %s', (_where, kept) => {
      expect(ledger.redactCut(`${'x'.repeat(40)} ${kept}`)).toBe(`${'x'.repeat(40)} <secret:multi>`);
    });

    it('rewrites the part with the whitespace as the value writes it, or widened', () => {
      expect(ledger.redactCut(`pad ${lead}${separator}${tail.slice(0, 3)}`)).toBe('pad <secret:multi>');
      expect(ledger.redactCut(`pad ${lead}\n\n\n${tail.slice(0, 3)}`)).toBe('pad <secret:multi>');
    });
  });

  it('rewrites a cut hex value with a line break, and one whose leading whitespace the reader trimmed', () => {
    const hex = new SecretLedger([['hex', '0f3a9c71e4b2d85601aa7c3e\n9b84f0c2d17e6a35b9f04c8d2e71a6b3c95d08f4e2a7b61c3d9e0f5a8b47c26']]);
    expect(hex.redactCut('id 0f3a9c71e4b2d85601aa7c3e 9b84f0c2d1')).toBe('id <secret:hex>');
    const padded = new SecretLedger([['padded', '\n\t  padded-secret-value-2718']]);
    expect(padded.redactCut('value: padded-secr')).toBe('value:<secret:padded>');
    expect(padded.redactCut('padded-secr')).toBe('<secret:padded>');
  });

  it('changes nothing with no value registered', () => {
    expect(new SecretLedger().redactCut('anything at all')).toBe('anything at all');
  });
});

describe('redactFragments', () => {
  const SECRET = 'cut-secret-Kq7ZrT2mWx9pLd4sNv8bHc3jFg6yQa1eUo5iRk0tYw2zXn7uM';

  it('rewrites a run of 8 or more characters of a value anywhere in the text, and leaves a shorter one', () => {
    const ledger = new SecretLedger([['apiKey', SECRET]]);
    expect(ledger.redactFragments(`cut ${SECRET.slice(0, 59)}`)).toBe('cut <secret:apiKey>');
    expect(ledger.redactFragments(`sel ${SECRET.slice(5, 45)} end`)).toBe('sel <secret:apiKey> end');
    expect(ledger.redactFragments(`a ${SECRET.slice(20, 28)} b`)).toBe('a <secret:apiKey> b');
    expect(ledger.redactFragments(`a ${SECRET.slice(20, 27)} b`)).toBe(`a ${SECRET.slice(20, 27)} b`);
    expect(ledger.redactFragments('plain text, 0123456789 and more')).toBe('plain text, 0123456789 and more');
  });

  it('rewrites whole values in every spelling first, then the fragments between them, and never a marker', () => {
    const ledger = new SecretLedger([['member', 'pa"ss-word-2718-xyz']]);
    expect(ledger.redactFragments('{"v":"pa\\"ss-word-2718-xyz"} ss-word-2718')).toBe('{"v":"<secret:member>"} <secret:member>');
    expect(ledger.redactFragments('<secret:member> and <secret:member>')).toBe('<secret:member> and <secret:member>');
  });

  it('leaves the whitespace at either end of a fragment, so a +/- line prefix that splits a multi-line value keeps its line break', () => {
    const value = ['-----BEGIN KEY-----', 'xKeHYQKKYmUIHQUvbL7GD750SXH0WBXc', 'S6zifhBTNEGyB9oJAIa5tz5ysBf2KeiK', 'CWRxVgjsPQIi0i7ipQkTw1bSSj4Do4fN', '-----END KEY-----'].join('\n');
    const ledger = new SecretLedger([['k', value]]);
    const diff = '@@ -2,3 +2,3 @@ xKeHYQKKYmUIHQUvbL7GD750SXH0WBXc\n S6zifhBTNEGyB9oJAIa5tz5ysBf2KeiK\n-CWRxVgjsPQIi0i7ipQkTw1bSSj4Do4fN\n+rotated\n other line\n';
    expect(ledger.redactFragments(diff)).toBe('@@ -2,3 +2,3 @@ <secret:k>\n-<secret:k>\n+rotated\n other line\n');
  });

  it('rewrites a fragment that starts on the whitespace left after another, so a second pass changes nothing', () => {
    const ledger = new SecretLedger([['phrase', 'alpha bravo charlie delta']]);
    const once = ledger.redactFragments('note: bravo charlie\nbravo c\n');
    expect(once).toBe('note: <secret:phrase>\n<secret:phrase>\n');
    expect(ledger.redactFragments(once)).toBe(once);
    expect(new SecretLedger([['k', 'PQRSTUVW zzz abcdefghij']]).redactFragments('PQRSTUVW abcdefg')).toBe('<secret:k> <secret:k>');
  });

  it('names a run two values share after the longer, and a whole shorter value after itself', () => {
    const short = 'ovl-secret-AbCdEfGhIjKlMnOpQrSt';
    const long = `${short}UvWxYz0123456789ABCDEFGHIJKLMN`;
    const ledger = new SecretLedger([
      ['short', short],
      ['long', long],
    ]);
    expect(ledger.redactFragments(`x ${short.slice(0, 20)}`)).toBe('x <secret:long>');
    expect(ledger.redactFragments(`x ${long.slice(0, 59)}`)).toBe('x <secret:short><secret:long>');
  });

  it('rewrites a base64 run that decodes to a value or a fragment whole, and leaves other runs', () => {
    const ledger = new SecretLedger([['basic', 'S3cretPassw0rd']]);
    const header = `Basic ${Buffer.from('bbuser:S3cretPassw0rd').toString('base64')}`;
    expect(ledger.redactFragments(header)).toBe('Basic <secret:basic>');
    expect(ledger.redactFragments(Buffer.from('x:S3cretPa').toString('base64url'))).toBe('<secret:basic>');
    const clean = `Basic ${Buffer.from('bbuser:other-password').toString('base64')} authorization`;
    expect(ledger.redactFragments(clean)).toBe(clean);
  });

  it('rewrites a base64 run that starts with text the encoding does not', () => {
    const ledger = new SecretLedger([['basic', 'S3cretPassw0rd']]);
    const encoded = Buffer.from('ada:S3cretPassw0rd').toString('base64url');
    for (const prefix of ['https://app.test/reset/', 'cookie=v2_', 'tokenValue', 'x-']) {
      expect(ledger.redactFragments(`${prefix}${encoded}`)).not.toContain(encoded.slice(4, 16));
    }
    expect(ledger.redactFragments(`https://app.test/reset/${encoded}`)).toBe('https://app.<secret:basic>');
  });

  it('reads a marker a base64 run already encodes as page text, not as a value', () => {
    const ledger = new SecretLedger([
      ['basic', 'S3cretPassw0rd'],
      ['other', 'Oth3r-Secret-Value'],
    ]);
    const page = Buffer.from('shown <secret:basic> here').toString('base64');
    expect(ledger.redactFragments(page)).toBe(page);
    expect(ledger.redactFragments(Buffer.from('<secret:other> ada:S3cretPassw0rd').toString('base64'))).toBe('<secret:basic>');
  });

  it('rewrites a whole short value in a base64 run', () => {
    const ledger = new SecretLedger([['pin', 'pw1234']]);
    for (const prefix of ['', 'a', 'ab']) {
      expect(ledger.redactFragments(`t=${Buffer.from(`${prefix}u:pw1234`).toString('base64')}`)).toBe('t=<secret:pin>');
    }
  });

  it('rewrites a fragment in another case, and leaves a shorter one', () => {
    const ledger = new SecretLedger([['apiKey', SECRET]]);
    expect(ledger.redactFragments(`sel ${SECRET.slice(5, 45).toUpperCase()} end`)).toBe('sel <secret:apiKey> end');
    expect(ledger.redactFragments(`a ${SECRET.slice(20, 28).toLowerCase()} b`)).toBe('a <secret:apiKey> b');
    expect(ledger.redactFragments(`a ${SECRET.slice(20, 27).toUpperCase()} b`)).toBe(`a ${SECRET.slice(20, 27).toUpperCase()} b`);
  });

  it('folds a fragment as whole-value matching does, keeping every index', () => {
    const ledger = new SecretLedger([
      ['turkish', 'fragment-igloo-sigma-2718'],
      ['longS', 'long-ſecret-ſtring-3141'],
    ]);
    const turkish = 'fragment-igloo-sigma-2718'.slice(0, 20).toLocaleUpperCase('tr');
    expect(turkish).toContain('İ');
    expect(ledger.redactFragments(`x ${turkish} y`)).toBe('x <secret:turkish> y');
    expect(ledger.redactFragments(`x ${'long-ſecret-ſtring-3141'.slice(3, 18).toUpperCase()} y`)).toBe('x <secret:longS> y');
  });

  it('rewrites a fragment spanning a whitespace run the text collapsed, widened, or spelled otherwise, run included', () => {
    const ledger = new SecretLedger([['multi', 'abcde\r\n\tfghijklmnopqrstu']]);
    for (const separator of [' ', '\n', ' ', '  \t ']) {
      expect(ledger.redactFragments(`cut [abcde${separator}fgh] end`)).toBe('cut [<secret:multi>] end');
    }
    expect(ledger.redactFragments('plain abcde xyz fghij')).toBe('plain abcde xyz fghij');
  });

  it.each([
    ['single spaces', 'var a = 1; '],
    ['line breaks and indentation', 'var a = 1;\n    '],
  ])('reads a large text with %s in about its own size, and still finds a fragment at its end', (_kind, line) => {
    const ledger = new SecretLedger([['apiKey', SECRET]]);
    const text = `${line.repeat(Math.ceil(8_000_000 / line.length))}${SECRET.slice(10, 30)}`;
    // Typed arrays live outside the heap, so both count; a collection mid-scan only lowers the figure.
    const used = (): number => process.memoryUsage().heapUsed + process.memoryUsage().arrayBuffers;
    const before = used();
    // CPU time, not wall time: time other processes hold this CPU does not count.
    const cpu = process.cpuUsage();
    const redacted = ledger.redactFragments(text);
    const { user, system } = process.cpuUsage(cpu);
    expect((user + system) / 1_000).toBeLessThan(5_000);
    expect(used() - before).toBeLessThan(text.length * 16);
    expect(redacted.endsWith('<secret:apiKey>')).toBe(true);
  });

  it.each([
    ['single spaces', ' '],
    ['line breaks and indentation', '\n    '],
  ])('scans a long text with %s in one linear pass', (_kind, separator) => {
    const ledger = new SecretLedger([['apiKey', SECRET]]);
    const scan = (repeats: number): number => {
      const text = `${SECRET.slice(0, 7).toUpperCase()}${separator}`.repeat(repeats);
      let fastest = Infinity;
      for (let run = 0; run < 3; run += 1) {
        const cpu = process.cpuUsage();
        expect(ledger.redactFragments(text)).toBe(text);
        const { user, system } = process.cpuUsage(cpu);
        fastest = Math.min(fastest, (user + system) / 1_000);
      }
      return fastest;
    };
    const once = scan(10_000);
    // A ratio holds on fast and slow machines: 32 times the text costs about 32 times the time.
    // A break table grown 64 entries at a time reads about twice the bound or more.
    expect(scan(320_000) / Math.max(once, 1)).toBeLessThan(96);
  });

  it('changes nothing with no value registered', () => {
    expect(new SecretLedger().redactFragments('anything at all')).toBe('anything at all');
  });
});

describe('StreamRedactor', () => {
  const secret = 'synthetic-stream-secret-2718';
  const ledger = (): SecretLedger => new SecretLedger([['token', secret]]);

  it('redacts a value split across two writes', () => {
    const stream = new StreamRedactor(ledger());
    const first = stream.push('token synthetic-stream-');
    const second = stream.push('secret-2718 leaked\n');
    expect(first).not.toContain('synthetic');
    expect(first + second).toBe('token <secret:token> leaked\n');
  });

  it('passes a finished line through at once and holds an unfinished one for the next write', () => {
    const stream = new StreamRedactor(ledger());
    expect(stream.push('hello\n')).toBe('hello\n');
    expect(stream.push('progress')).toBe('');
    expect(stream.push(' 50%\n')).toBe('progress 50%\n');
  });

  it('redacts a value on the last of several finished lines, right before the CRLF that ends the write', () => {
    const stream = new StreamRedactor(ledger());
    expect(stream.push(`one\ntwo\nkey=${secret}\r\n`)).toBe('one\ntwo\nkey=<secret:token>\r\n');
    expect(stream.flush()).toBe('');
  });

  it('holds no more of a long unfinished line than the longest spelling less one character', () => {
    const registered = ledger();
    const stream = new StreamRedactor(registered);
    const held = registered.maxFormLength - 1;
    expect(stream.push('x'.repeat(200))).toBe('x'.repeat(200 - held));
    expect(stream.flush()).toBe('x'.repeat(held));
  });

  it('moves the cut back over an occurrence it would split, on a line after a finished one', () => {
    const stream = new StreamRedactor(ledger());
    expect(stream.push(`${secret}\nprefix ${secret}${'y'.repeat(30)}`)).toBe('<secret:token>\nprefix ');
    expect(stream.flush()).toBe(`<secret:token>${'y'.repeat(30)}`);
  });

  it('moves the cut back over an occurrence of a multi-line value whose line break falls at the cut', () => {
    const note = 'line-one-4417\nline-two-9920';
    const registered = new SecretLedger([['note', note]]);
    const stream = new StreamRedactor(registered);
    const filler = 'z'.repeat(registered.maxFormLength - 1 - 'line-two-9920'.length);
    expect(stream.push(`pad\n${'x'.repeat(10)}${note}${filler}`)).toBe(`pad\n${'x'.repeat(10)}`);
    expect(stream.flush()).toBe(`<secret:note>${filler}`);
  });

  it('holds nothing when no value is registered', () => {
    const stream = new StreamRedactor(new SecretLedger());
    expect(stream.push('partial')).toBe('partial');
    expect(stream.flush()).toBe('');
  });

  it('redacts a run of overlapping occurrences longer than any buffer as the whole would, holding under two spellings', () => {
    const periodic = new SecretLedger([['s', 'abababab']]);
    const stream = new StreamRedactor(periodic);
    const text = 'ab'.repeat(40_000);
    let out = '';
    for (let at = 0; at < text.length; at += 1_001) out += stream.push(text.slice(at, at + 1_001));
    expect(out).not.toContain('abababab');
    const tail = stream.flush();
    expect(tail.replaceAll('<secret:s>', 'abababab').length).toBeLessThan(2 * periodic.maxFormLength);
    expect(out + tail).toBe(periodic.redact(text));
    expect(out + tail).toBe('<secret:s>'.repeat(10_000));
  });

  it('decodes bytes as UTF-8, so a character split across two writes still completes a value', () => {
    const euro = new SecretLedger([['pay', 'pay€2718secret']]);
    const stream = new StreamRedactor(euro);
    const bytes = Buffer.from('token pay€2718secret leaked\n', 'utf8');
    const mid = Buffer.byteLength('token pay') + 1;
    const first = stream.push(bytes.subarray(0, mid));
    const second = stream.push(bytes.subarray(mid));
    expect(first).not.toContain('�');
    expect(first + second).toBe('token <secret:pay> leaked\n');
  });

  it('releases an unfinished character on flush instead of holding it', () => {
    const stream = new StreamRedactor(ledger());
    expect(stream.push(Buffer.from([0x68, 0x69, 0xe2])) + stream.flush()).toBe('hi�');
  });

  it('releases an unfinished character before a string write instead of letting the string pass it', () => {
    const stream = new StreamRedactor(new SecretLedger());
    expect(stream.push(Buffer.from([0xc3])) + stream.push('X') + stream.push(Buffer.from([0xa9])) + stream.flush()).toBe('�X�');
  });

  it('keeps an unfinished character across an empty string write, which writes nothing', () => {
    const stream = new StreamRedactor(new SecretLedger());
    expect(stream.push(Buffer.from([0xc3])) + stream.push('') + stream.push(Buffer.from([0xa9])) + stream.flush()).toBe('é');
  });

  describe('a marker split across writes', () => {
    const short = (): SecretLedger => new SecretLedger([['apiKey', 'apq000']]);

    it('holds an unfinished marker until it closes, so no piece of it is redacted on its own', () => {
      const stream = new StreamRedactor(short());
      expect(stream.push('<secret:api')).toBe('');
      expect(stream.push('Key>')).toBe('');
      expect(stream.flush()).toBe('<secret:apiKey>');
    });

    it('releases a lone < whole once ordinary text follows it', () => {
      const stream = new StreamRedactor(short());
      expect(stream.push('see <')).toBe('');
      expect(stream.push('b> and more text')).toBe('see <b> and more');
      expect(stream.flush()).toBe(' text');
    });

    it('releases an unfinished marker as is on flush', () => {
      const stream = new StreamRedactor(short());
      expect(stream.push('note <secret:abc')).toBe('note ');
      expect(stream.flush()).toBe('<secret:abc');
    });

    it('holds no unfinished marker as long as the longest known marker', () => {
      const stream = new StreamRedactor(short());
      const name = 'a'.repeat(20);
      expect(stream.push(`note <secret:${name}`)).toBe(`note <secret:${name.slice(0, 15)}`);
      expect(stream.flush()).toBe(name.slice(15));
    });
  });

  describe('a known marker already in the stream', () => {
    /** What `text` streams to when it arrives in two writes, cut after `split` characters. */
    const streamed = (registered: SecretLedger, text: string, split: number): string => {
      const stream = new StreamRedactor(registered);
      return stream.push(text.slice(0, split)) + stream.push(text.slice(split)) + stream.flush();
    };

    // `>Zabcd` matches `>zabcd` across the end of `<secret:a>` and the start of `b`, which `redact` never reads.
    it('keeps the cut out of a marker a value starting with > runs into', () => {
      const registered = new SecretLedger([['a', '>Zabcd'], ['b', 'zabcdefgh1']]);
      const text = '<secret:a>zabcdefgh1 (end)';
      const stream = new StreamRedactor(registered);
      expect(stream.push(text) + stream.flush()).toBe('<secret:a><secret:b> (end)');
      expect(registered.redact(text)).toBe('<secret:a><secret:b> (end)');
    });

    it('lets a finished line through at once when a name holds a line break but no marker can run into the line', () => {
      const stream = new StreamRedactor(new SecretLedger([['team\nname', '0123456789']]));
      expect(stream.push('READY\n')).toBe('READY\n');
    });

    // Each shape streams wrong on main at some split; every split must redact to what the whole text does.
    it.each([
      {
        shape: 'a name with spaces, longer than the held tail, before a value starting with >',
        entries: [['api key with long name', '>Zabcd'], ['c', 'zabcdefgh1']],
        text: 'xxxxx <secret:api key with long name>zabcdefgh1 tail tail',
      },
      {
        shape: 'a marker starting inside a complete one redact picks first',
        entries: [['x<secret:a', 'outerpass'], [`a>${'q'.repeat(30)}`, 'unusedpass'], ['b', 'q>Zab1x']],
        text: `<secret:x<secret:a>${'q'.repeat(30)}>Zab1x tail tail tail`,
      },
      {
        shape: 'a longer marker starting where a complete shorter one does',
        entries: [['a', 'abcdef1'], [`a>${'Q'.repeat(20)}`, 'abcdefghijk2'], ['c', 'QQ>Xyz'], ['d', 'Xyzsecret9']],
        text: `<secret:a>${'Q'.repeat(20)}>Xyzsecret9 tail tail tail`,
      },
      {
        shape: 'an unfinished marker around a complete one',
        entries: [['s', 'AAAAAA'], ['a', 'xxxxxx'], ['AAAAAA<secret:a>z', 'yyyyyy']],
        text: 'qqq<secret:AAAAAA<secret:a>z>qqq',
      },
      {
        shape: 'a name holding a line break',
        entries: [['line\nbreak', '>Zabcd'], ['b', 'zabcdefgh1']],
        text: 'pad\n<secret:line\nbreak>zabcdefgh1 tail',
      },
    ])('redacts every two-write split like the whole text: $shape', ({ entries, text }) => {
      const registered = new SecretLedger(entries.map(([name, value]) => [name!, value!] as const));
      for (let split = 1; split < text.length; split += 1) {
        expect(streamed(registered, text, split), `split at ${split}`).toBe(registered.redact(text));
      }
    });

    it.each([
      ['a', 'b'],
      ['api key with long name', 'clé<1>'],
      ['line\nbreak', 'b'],
      ['x<secret:a', `a>${'q'.repeat(30)}`],
    ])('redacts any chunking of text with markers named %j and %j in it to what the whole text redacts to', (a, b) => {
      const registered = new SecretLedger([[a, '>Zabcd'], [b, 'zabcdefgh1']]);
      const parts = [`<secret:${a}>`, `<secret:${b}>`, `<secret:${a}`, `<secret:${b}`, '>Zabcd', 'zabcdefgh1', '>', '<', 'z', 'ab', ' ', '\n', '<secret:'];
      const random = seeded(1423);
      for (let run = 0; run < 500; run += 1) {
        const text = Array.from({ length: 1 + Math.floor(random() * 12) }, () => parts[Math.floor(random() * parts.length)]).join('');
        const stream = new StreamRedactor(registered);
        let out = '';
        for (let at = 0; at < text.length;) {
          const size = 1 + Math.floor(random() * 24);
          out += stream.push(text.slice(at, at + size));
          at += size;
        }
        expect(out + stream.flush(), JSON.stringify(text)).toBe(registered.redact(text));
      }
    });
  });
});

/** A small seeded PRNG (mulberry32), so a failing chunking reproduces. */
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
