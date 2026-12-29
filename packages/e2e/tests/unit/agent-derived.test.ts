import { describe, expect, it } from 'vitest';
import { derivedJoinReason, derivedReason } from '@e2e-dev/core/lib/agent/derived';

describe('derivedReason', () => {
  it('treats values spelled out by the instruction or the params as literal', () => {
    expect(derivedReason('Nimbus Paper Co', 'Add a supplier named "Nimbus Paper Co".', undefined)).toBeUndefined();
    expect(derivedReason('4.25', 'unit price 4.25, unit Ream', undefined)).toBeUndefined();
    expect(derivedReason('Helios Robotics', 'Complete the wizard with the given details', { company: 'Helios Robotics', seats: 25 })).toBeUndefined();
    expect(derivedReason('25', 'fill the form', { seats: 25 })).toBeUndefined();
    expect(derivedReason('  nimbus paper co ', 'Add "Nimbus Paper Co"', undefined)).toBeUndefined();
  });

  it('names the token rule for a reference read off a screen the step saw, and the node rule when a node says exactly that', () => {
    const shown = ['Your ticket', 'Reference TK-4972'];
    expect(derivedReason('TK-4972', 'Enter the details of the ticket you were issued earlier.', undefined, { shown })).toBe('minted-token');
    expect(derivedReason('TK-4972', 'Enter the ticket reference.', undefined, { shown: new Set(shown) })).toBe('minted-token');
    expect(derivedReason('TK-4972', 'Enter the ticket reference.', undefined, { shown: ['Reference', 'TK-4972'] })).toBe('whole-node');
  });

  it('names pixels for any non-literal value once the model was shown a screenshot, which may carry text the tree does not', () => {
    expect(derivedReason('TK-4972', 'enter the code drawn on the canvas', undefined, { shown: ['Code'], pixels: true })).toBe('pixels');
    expect(derivedReason('Jane Merchant', 'fill in the form with plausible details', undefined, { pixels: true })).toBe('pixels');
    expect(derivedReason('Nimbus Paper Co', 'Add "Nimbus Paper Co"', undefined, { pixels: true })).toBeUndefined();
    expect(derivedReason('Jane Merchant', 'fill in the form with plausible details', undefined, { pixels: false })).toBeUndefined();
  });

  it('treats a value the model composed itself as literal, so the flow replays', () => {
    expect(derivedReason('Jane Merchant', 'fill in the signup form with plausible details', undefined)).toBeUndefined();
    expect(derivedReason('jane@example.com', 'fill in the signup form', undefined, { shown: ['Step 1 of 3'] })).toBeUndefined();
  });

  it('reads a value off the screen when a node says exactly that, never a word inside a sentence', () => {
    expect(derivedReason('Jane', 'fill in the form', undefined, { shown: ['Jane', 'Sign out'] })).toBe('whole-node');
    expect(derivedReason('Jane', 'fill in the form', undefined, { shown: ['  jane '] })).toBe('whole-node');
    expect(derivedReason('Jane', 'fill in the form', undefined, { shown: ['Welcome back, Jane'] })).toBeUndefined();
    const rows = ['Row one', 'Row two', 'Filled'];
    expect(derivedReason('one', 'fill the two fields', undefined, { shown: rows })).toBeUndefined();
    expect(derivedReason('two', 'fill the two fields', undefined, { shown: rows })).toBeUndefined();
  });

  it('matches a data-shaped value as a whole token of shown text, never inside a longer one', () => {
    expect(derivedReason('123', 'pay with any CVC', undefined, { shown: ['CVC', 'Pay 10,99 US$', 'n20123'] })).toBeUndefined();
    expect(derivedReason('Jane', 'fill the form', undefined, { shown: ['Janet Leigh'] })).toBeUndefined();
    expect(derivedReason('123', 'enter the code', undefined, { shown: ['Your code is 123'] })).toBe('minted-token');
    expect(derivedReason('TK-4972', 'enter the reference', undefined, { shown: ['Reference: TK-4972.'] })).toBe('minted-token');
    expect(derivedReason('A1B2', 'enter the code', undefined, { shown: ['Code A1B2 expires soon'] })).toBe('minted-token');
  });

  it('flags a digit the model chose beside a numbered label: a known limit of the glyph test', () => {
    expect(derivedReason('1', 'fill the fields', undefined, { shown: ['Row 1', 'Row 2'] })).toBe('minted-token');
  });

  it('prefers the node rule over the token rule when both apply', () => {
    expect(derivedReason('123', 'enter the code', undefined, { shown: ['Your code is 123', '123'] })).toBe('whole-node');
  });

  it('names the token rule for any value typed into a one-time-code field, one digit per box included', () => {
    const shown = ['Your code is 482913'];
    const goal = 'type the code shown on the page into the code boxes';
    for (const digit of '482913') {
      expect(derivedReason(digit, goal, undefined, { shown }), digit).toBeUndefined();
      expect(derivedReason(digit, goal, undefined, { shown, inputPurpose: 'one-time-code' }), digit).toBe('minted-token');
    }
    expect(derivedReason('482913', goal, undefined, { inputPurpose: 'one-time-code' })).toBe('minted-token');
    expect(derivedReason('4', goal, undefined, { shown, inputPurpose: 'username' })).toBeUndefined();
    expect(derivedReason('4', goal, undefined, { shown, inputPurpose: 'none' })).toBeUndefined();
  });

  it('replays a whole one-time code the instruction or the params spell out', () => {
    const otp = { inputPurpose: 'one-time-code' } as const;
    expect(derivedReason('482913', 'enter the code 482913', undefined, otp)).toBeUndefined();
    expect(derivedReason('482913', 'enter the code', { code: '482913' }, otp)).toBeUndefined();
  });

  it('never replays a lone digit in a one-time-code box, whatever the instruction or the params say', () => {
    const otp = { inputPurpose: 'one-time-code' } as const;
    expect(derivedReason('6', 'enter the 6-digit code shown on the page', undefined, otp)).toBe('minted-token');
    expect(derivedReason('4', 'enter the code', { code: '482913' }, otp)).toBe('minted-token');
  });

  it('never replays a chunk of a longer number in a one-time-code field', () => {
    const otp = { inputPurpose: 'one-time-code' } as const;
    expect(derivedReason('482', 'enter the code', { phone: '4825551234' }, otp)).toBe('minted-token');
    expect(derivedReason('482', 'enter the code', { code: '482913' }, otp)).toBe('minted-token');
    expect(derivedReason('482', 'enter the code 482913', undefined, otp)).toBe('minted-token');
    expect(derivedReason('482', 'enter 482 then 913', undefined, otp)).toBeUndefined();
    expect(derivedReason('482', 'enter the code', { first: '482' }, otp)).toBeUndefined();
  });

  it('never treats an empty value as derived', () => {
    expect(derivedReason('', 'anything', undefined)).toBeUndefined();
    expect(derivedReason('   ', 'anything', undefined)).toBeUndefined();
  });
});

describe('derivedJoinReason', () => {
  const shown = ['Your code is 482913'];

  it('names the token rule for values typed in a row that join into a code the screen showed as a word', () => {
    expect(derivedJoinReason('482913', 'enter the code', undefined, { shown })).toBe('minted-token');
    expect(derivedJoinReason('482913', 'enter the code', undefined, { shown: ['Code', '482913'] })).toBe('whole-node');
  });

  it('replays a joined value the instruction or the params spell out', () => {
    expect(derivedJoinReason('482913', 'enter the code', { code: '482913' }, { shown })).toBeUndefined();
    expect(derivedJoinReason('482913', 'enter the code 482913', undefined, { shown })).toBeUndefined();
  });

  it('keeps values that join into no shown text, or into part of a longer word', () => {
    expect(derivedJoinReason('JaneDoe', 'fill in the name', undefined, { shown: ['Welcome'] })).toBeUndefined();
    expect(derivedJoinReason('82913', 'enter the code', undefined, { shown })).toBeUndefined();
    expect(derivedJoinReason('', 'enter the code', undefined, { shown })).toBeUndefined();
  });
});
