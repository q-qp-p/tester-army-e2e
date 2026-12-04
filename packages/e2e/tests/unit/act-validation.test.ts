import { describe, expect, it } from 'vitest';

import { redactParams, validateActOptions, validateParams, validateVerdict } from '@e2e-dev/core/lib/agent/act-validation';
import { AgentError, isAgentError } from '@e2e-dev/core/lib/agent/error';
import { templateParams } from '@e2e-dev/core/lib/cache/template';
import { unique } from '@e2e-dev/core/lib/params';
import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';

describe('validateActOptions', () => {
  it('accepts the options bag and an absent one', () => {
    expect(() => validateActOptions(undefined, 0)).not.toThrow();
    expect(() =>
      validateActOptions({ params: { plan: 'pro' }, timeout: 1_000, maxSteps: 3, maxModelCalls: 4 }, 0),
    ).not.toThrow();
  });

  it('names the move for the pre-0.8 act(instruction, params) call', () => {
    expect(() => validateActOptions({ name: 'Ada', email: 'ada@example.test' } as never, 0)).toThrow(
      expect.objectContaining({
        code: 'INVALID_ARGUMENT',
        message:
          'agent.act options has no keys "name", "email"; the values an instruction refers to go under params: act(instruction, { params: { name, email } })',
      }),
    );
  });

  it('takes an onAction function and refuses any other value', () => {
    expect(() => validateActOptions({ onAction: () => undefined }, 0)).not.toThrow();
    expect(() => validateActOptions({ onAction: 'screenshot' } as never, 0)).toThrow('options.onAction must be a function');
  });

  it('takes an onBeforeAction function and refuses any other value', () => {
    expect(() => validateActOptions({ onBeforeAction: async () => undefined }, 0)).not.toThrow();
    expect(() => validateActOptions({ onBeforeAction: 'screenshot' } as never, 0)).toThrow('options.onBeforeAction must be a function');
  });

  it('names schema and vision as capabilities act does not have', () => {
    expect(() => validateActOptions({ schema: {} } as never, 0)).toThrow(
      expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringMatching(/options\.schema/) }),
    );
    expect(() => validateActOptions({ vision: false } as never, 0)).toThrow(
      expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringMatching(/takes no vision option/) }),
    );
    expect(() => validateActOptions({ vision: true } as never, 0)).toThrow(ConfigurationError);
  });
});

describe('validateParams', () => {
  it('accepts an object reached by two paths, and refuses only a real cycle', () => {
    const address = { street: '1 Main St', city: 'Springfield' };
    const { projected } = validateParams({ billing: address, shipping: address, tags: [address, address] }, 'agent.act');
    expect(projected).toEqual({ billing: address, shipping: address, tags: [address, address] });
    const loop: Record<string, unknown> = {};
    loop.self = { loop };
    expect(() => validateParams(loop as never, 'agent.act')).toThrow('agent.act params contains a cycle');
  });

  it('stops a shared DAG that expands past the size limit before it builds the copies', () => {
    let shared: unknown = 'x';
    for (let level = 0; level < 30; level += 1) shared = [shared, shared];
    expect(() => validateParams({ shared } as never, 'agent.act')).toThrow(
      expect.objectContaining({ code: 'INVALID_ARGUMENT', message: 'agent.act params exceed 65536 canonical bytes' }),
    );
  });

  it('stops a large array shared many times before it copies it past the size limit', () => {
    const row = Array.from({ length: 20_000 }, () => 0);
    expect(() => validateParams({ grid: Array.from({ length: 30_000 }, () => row) } as never, 'agent.act')).toThrow(
      expect.objectContaining({ code: 'INVALID_ARGUMENT', message: 'agent.act params exceed 65536 canonical bytes' }),
    );
  });

  it('stops a long string or key shared many times before JSON writes out every copy', () => {
    let text: unknown = 'x'.repeat(65_536 / 4);
    let keyed: unknown = { ['k'.repeat(65_536 / 4)]: 0 };
    for (let level = 0; level < 14; level += 1) {
      text = [text, text];
      keyed = [keyed, keyed];
    }
    for (const shared of [text, keyed]) {
      expect(() => validateParams({ shared } as never, 'agent.act')).toThrow(
        expect.objectContaining({ code: 'INVALID_ARGUMENT', message: 'agent.act params exceed 65536 canonical bytes' }),
      );
    }
  });

  it('stops a sparse array before JSON writes out its holes', () => {
    const slots: unknown[] = [];
    slots.length = 1_000_000_000;
    expect(() => validateParams({ slots } as never, 'agent.act')).toThrow(
      expect.objectContaining({ code: 'INVALID_ARGUMENT', message: 'agent.act params exceed 65536 canonical bytes' }),
    );
  });

  it('names an undefined value as the problem however many there are', () => {
    const params = Object.fromEntries(Array.from({ length: 70_000 }, (_, index) => [`k${String(index)}`, undefined]));
    expect(() => validateParams(params as never, 'agent.act')).toThrow('must be JSON-safe');
  });
});

describe('redactParams', () => {
  const SECRET = 'sk_param_4Rt9Zq';
  const redact = (text: string) => text.replaceAll(SECRET, '<secret:probe>');

  it('redacts keys and leaves and moves unique() templates with their leaves, so the cache key slots them', () => {
    const { projected, templates } = validateParams({
      note: SECRET,
      [`account ${SECRET}`]: { name: unique(`E2E ${SECRET} 42`), tags: [SECRET, 7] },
    }, 'agent.act');
    expect(templates).toEqual([{ pointer: `/account ${SECRET}/name`, value: `E2E ${SECRET} 42` }]);
    const redacted = redactParams(projected!, templates, redact, 'agent.act');
    expect(redacted.params).toEqual({
      note: '<secret:probe>',
      'account <secret:probe>': { name: 'E2E <secret:probe> 42', tags: ['<secret:probe>', 7] },
    });
    expect(redacted.templates).toEqual([{ pointer: '/account <secret:probe>/name', value: 'E2E <secret:probe> 42' }]);
    expect(templateParams(redacted.params, redacted.templates)).toEqual({
      note: '<secret:probe>',
      'account <secret:probe>': { name: '{{param:/account <secret:probe>/name}}', tags: ['<secret:probe>', 7] },
    });
  });

  it('keeps a __proto__ key as an own property', () => {
    const { projected, templates } = validateParams(JSON.parse(`{"__proto__":"${SECRET}","note":"x"}`) as Record<string, string>, 'agent.act');
    const redacted = redactParams(projected!, templates, redact, 'agent.act');
    expect(Object.hasOwn(redacted.params, '__proto__')).toBe(true);
    expect(JSON.stringify(redacted.params)).toBe('{"__proto__":"<secret:probe>","note":"x"}');
  });

  it('refuses two keys that redact alike instead of dropping one', () => {
    const { projected, templates } = validateParams({ nested: { [`id ${SECRET}`]: 1, 'id <secret:probe>': 2 } }, 'agent.act');
    expect(() => redactParams(projected!, templates, redact, 'agent.act')).toThrow(
      expect.objectContaining({
        code: 'INVALID_ARGUMENT',
        message: 'agent.act params has two keys that read "id <secret:probe>" once secret values are redacted; a key cannot be told apart by a secret',
      }),
    );
  });
});

describe('agent error codes', () => {
  // Names every object inherits: an `in` check on the code table would take them as codes.
  const inherited = ['constructor', 'toString', '__proto__'];

  it.each(inherited)('refuses %s as a verdict errorCode', (errorCode) => {
    expect(() => validateVerdict({ status: 'failed', summary: 'no', errorCode }, 'custom', (text) => text)).toThrow(
      `unknown errorCode ${JSON.stringify(errorCode)}`,
    );
  });

  it.each(inherited)('does not take an error coded %s for an agent error', (code) => {
    // A marked agent error from another realm whose code is not in the table.
    expect(isAgentError(Object.assign(new AgentError('ACTION_FAILED', 'x'), { code }))).toBe(false);
  });

  it('accepts a code from the table', () => {
    expect(validateVerdict({ status: 'failed', summary: 'no', errorCode: 'ACTION_FAILED' }, 'custom', (text) => text)).toEqual({
      status: 'failed',
      summary: 'no',
      errorCode: 'ACTION_FAILED',
    });
  });
});
