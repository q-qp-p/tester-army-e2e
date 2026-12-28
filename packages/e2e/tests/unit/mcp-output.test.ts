import { describe, expect, it } from 'vitest';
import { SecretLedger } from '@e2e-dev/core/lib/internal/redact';
import { SessionOutput } from '../../src/session/output.ts';

const TOKEN = 'mcp-output-token-1';

function output(): { out: SessionOutput; ledger: SecretLedger; text: () => string } {
  const ledger = new SecretLedger();
  const written: string[] = [];
  const sink = (text: string): boolean => {
    written.push(text);
    return true;
  };
  return { out: new SessionOutput(sink, ledger), ledger, text: () => written.join('') };
}

describe('SessionOutput', () => {
  it('releases a held tail redacted once no tool call is in flight', async () => {
    const { out, ledger, text } = output();
    ledger.register('apiToken', TOKEN);
    let finishOther!: () => void;
    const other = out.duringCall(() => new Promise<void>((resolve) => (finishOther = resolve)));
    await out.duringCall(async () => {
      out.write('stdout', `tail: ${TOKEN.slice(0, 6)}`);
    });
    expect(text()).not.toContain(TOKEN.slice(0, 6));
    out.write('stdout', TOKEN.slice(6));
    finishOther();
    await other;
    expect(text()).toBe('tail: <secret:apiToken>');
  });

  it('releases a character cut short at shutdown as a replacement character', () => {
    const { out, text } = output();
    out.write('stdout', Buffer.from('é').subarray(0, 1));
    out.end();
    expect(text()).toBe('�');
  });

  it('redacts a value split across stdout and stderr, which land on one stream', () => {
    const { out, ledger, text } = output();
    ledger.register('apiToken', TOKEN);
    out.write('stdout', Buffer.from(TOKEN.slice(0, 6)));
    out.write('stderr', `${TOKEN.slice(6)}\n`);
    out.end();
    expect(text()).toBe('<secret:apiToken>\n');
  });

  it('puts its own lines on a line of their own after an unfinished user line', () => {
    const { out, text } = output();
    out.write('stdout', 'progress');
    out.log('e2e mcp: [info] closing');
    out.end();
    expect(text()).toMatch(/^progress\ne2e mcp: \[info\] closing\n$/);
  });
});
