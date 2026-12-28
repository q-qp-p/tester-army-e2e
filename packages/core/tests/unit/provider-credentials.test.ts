import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TargetSession } from '../../src/engine/surface.ts';
import { redactSecrets, registerProviderKey, registerProviderKeys } from '../../src/agent/public.ts';
import {
  carriedSecrets,
  PROVIDER_KEY_VARIABLES,
  processSecrets,
  redactProviderKeys,
  registerEngineRedactions,
  registerStaticSecrets,
  releaseSessionLedger,
  sessionLedger,
  staticOutputLedger,
  staticSecretLedger,
} from '../../src/run/secrecy.ts';

const NO_SECRETS = new Map();
const opened: TargetSession[] = [];

function fakeKey(): string {
  return `sk-test-${randomBytes(12).toString('hex')}`;
}

function newSession(): TargetSession {
  const session = {} as unknown as TargetSession;
  opened.push(session);
  return session;
}

beforeEach(() => {
  for (const name of PROVIDER_KEY_VARIABLES) vi.stubEnv(name, undefined);
});

afterEach(() => {
  for (const session of opened.splice(0)) releaseSessionLedger(session);
  vi.unstubAllEnvs();
});

describe('engine redactions', () => {
  it('redacts process, collection, report and session output without adding a secret', () => {
    const secrets = new Map();
    const key = fakeKey();
    const report = staticOutputLedger(secrets);
    const collection = staticSecretLedger(secrets);
    registerEngineRedactions([{ redactions: () => [{ name: 'transport', values: [key] }] }], secrets);
    const session = sessionLedger(newSession(), secrets);
    for (const ledger of [processSecrets, report, collection, session]) {
      expect(ledger.redact(key)).toBe('<secret:transport>');
    }
    expect(secrets.size).toBe(0);
    expect(carriedSecrets(session, secrets)).toEqual([]);
  });

  it.each(['short', '😀😀😀😀😀', 123456])('refuses invalid values such as %s', (value) => {
    expect(() => registerEngineRedactions([{ redactions: () => [{ name: 'transport', values: [value as string] }] }])).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining('at least 6') }),
    );
  });
});

describe('provider credentials in the environment', () => {
  it('redacts an environment key from session and process text as its own marker', () => {
    const name = 'OPENAI_API_KEY';
    const key = fakeKey();
    vi.stubEnv(name, key);
    const ledger = sessionLedger(newSession(), NO_SECRETS);
    expect(ledger.redact(`provider said: bad key ${key}.`)).toBe(`provider said: bad key <secret:${name}>.`);
    expect(processSecrets.redact(`echo ${key}`)).toBe(`echo <secret:${name}>`);
  });

  it('redacts a key set in the environment before the run registers its secrets', () => {
    const key = fakeKey();
    vi.stubEnv('OPENAI_API_KEY', key);
    registerStaticSecrets(NO_SECRETS);
    expect(processSecrets.redact(`rejected ${key}`)).toBe('rejected <secret:OPENAI_API_KEY>');
  });

  it('redacts the key as the provider uses it, without the spaces or line break around it', () => {
    const key = fakeKey();
    vi.stubEnv('OPENAI_API_KEY', `  ${key}\n`);
    const ledger = sessionLedger(newSession(), NO_SECRETS);
    expect(ledger.redact(`Bearer ${key}"`)).toBe('Bearer <secret:OPENAI_API_KEY>"');
  });

  it('redacts the key in the spellings a report or URL gives it', () => {
    const key = `${fakeKey()}/+=`;
    vi.stubEnv('ANTHROPIC_API_KEY', key);
    const ledger = sessionLedger(newSession(), NO_SECRETS);
    expect(ledger.redact(`q=${encodeURIComponent(key)}`)).toBe('q=<secret:ANTHROPIC_API_KEY>');
    expect(ledger.redact(JSON.stringify({ message: key }))).toBe('{"message":"<secret:ANTHROPIC_API_KEY>"}');
  });

  it('leaves the placeholder a local model server takes alone, so ordinary text is not rewritten', () => {
    vi.stubEnv('OPENAI_API_KEY', 'ollama');
    const ledger = sessionLedger(newSession(), NO_SECRETS);
    expect(ledger.redact('Open the ollama settings')).toBe('Open the ollama settings');
  });

  it('reads only the provider variables it names, not every variable that looks like a key', () => {
    const value = fakeKey();
    vi.stubEnv('E2E_PROBE_UNRELATED_SETTING', value);
    const ledger = sessionLedger(newSession(), NO_SECRETS);
    expect(ledger.redact(value)).toBe(value);
  });

  it('redacts a key set after an earlier session opened, in sessions opened later', () => {
    sessionLedger(newSession(), NO_SECRETS);
    const key = fakeKey();
    vi.stubEnv('XAI_API_KEY', key);
    expect(sessionLedger(newSession(), NO_SECRETS).redact(key)).toBe('<secret:XAI_API_KEY>');
  });

  it('keeps redacting a key after the session that first saw it ends', () => {
    const key = fakeKey();
    vi.stubEnv('OPENROUTER_API_KEY', key);
    const first = newSession();
    sessionLedger(first, NO_SECRETS);
    releaseSessionLedger(first);
    expect(sessionLedger(newSession(), NO_SECRETS).redact(key)).toBe('<secret:OPENROUTER_API_KEY>');
    expect(processSecrets.redact(key)).toBe('<secret:OPENROUTER_API_KEY>');
  });
});

describe('provider credentials leave the rest of secrecy as it was', () => {
  it('does not carry a key into a saved session', () => {
    const key = fakeKey();
    vi.stubEnv('OPENAI_API_KEY', key);
    const ledger = sessionLedger(newSession(), NO_SECRETS);
    ledger.register('token', 'run-secret-value-4410');
    expect(carriedSecrets(ledger, NO_SECRETS)).toEqual([['token', 'run-secret-value-4410']]);
    expect(ledger.entries().some(([, value]) => value === key)).toBe(false);
  });

  it('lets a run secret that holds the key win the marker, so the run names it', () => {
    const key = fakeKey();
    vi.stubEnv('OPENAI_API_KEY', key);
    const ledger = sessionLedger(newSession(), NO_SECRETS);
    ledger.register('apiKey', `${key}-suffix`);
    expect(ledger.redact(`${key}-suffix and ${key}`)).toBe('<secret:apiKey> and <secret:OPENAI_API_KEY>');
  });
});

describe('provider keys and the rest of redaction', () => {
  it('redacts a key from text this process alone writes before any session, such as a test filter note', () => {
    const key = fakeKey();
    vi.stubEnv('OPENAI_API_KEY', key);
    const ledger = staticOutputLedger(new Map());
    expect(ledger.redact(`note ${key}`)).toBe('note <secret:OPENAI_API_KEY>');
  });

  it('builds that ledger once per config, with the config\'s own secrets in it', () => {
    const secrets = new Map([['password', { name: 'password', purpose: 'password', value: 'config-secret-value-7719' }]]) as never;
    expect(staticOutputLedger(secrets)).toBe(staticOutputLedger(secrets));
    expect(staticOutputLedger(secrets).redact('config-secret-value-7719')).toBe('<secret:password>');
  });

  it('leaves a key in what a test id is made of, which the runner and a worker must redact alike whatever keys each knows', () => {
    const key = fakeKey();
    vi.stubEnv('OPENAI_API_KEY', key);
    registerProviderKey('agent.worker-only', `${key}-worker`);
    const ledger = staticSecretLedger(new Map());
    expect(ledger.redact(`title ${key} ${key}-worker`)).toBe(`title ${key} ${key}-worker`);
  });

  it('matches a key whole, never in part: keys of one provider share a prefix', () => {
    vi.stubEnv('OPENAI_API_KEY', 'sk-proj-shared-prefix-aaaa1111bbbb2222');
    const ledger = sessionLedger(newSession(), NO_SECRETS);
    ledger.register('token', 'run-secret-value-6613');
    const other = 'sk-proj-shared-prefix-cccc3333dddd4444';
    expect(ledger.redact(`diff ${other} secret-value-66`)).toBe(`diff ${other} secret-value-66`);
    expect(ledger.redact('sk-proj-shared-prefix-aaaa1111bbbb2222')).toBe('<secret:OPENAI_API_KEY>');
  });

  it('keeps a key that is also a secret of the run as that secret: named by the run, and rewritten in downloads', () => {
    const key = fakeKey();
    vi.stubEnv('OPENAI_API_KEY', key);
    const ledger = sessionLedger(newSession(), NO_SECRETS);
    ledger.register('apiKey', key);
    expect(ledger.redact(key)).toBe('<secret:apiKey>');
    expect(ledger.redactsAnything).toBe(true);
  });
});

describe('what an executor registers and redacts', () => {
  it('redacts a key an executor registers, trimmed, under the name it gave', () => {
    const key = fakeKey();
    expect(redactSecrets(key)).toBe(key);
    registerProviderKey('agent.saved-key', ` ${key}\n`);
    expect(redactSecrets(`quoted ${key}`)).toBe('quoted <secret:agent.saved-key>');
    expect(sessionLedger(newSession(), NO_SECRETS).redact(key)).toBe('<secret:agent.saved-key>');
  });

  it('redacts only provider keys with redactProviderKeys, not a value a session learned', () => {
    const key = fakeKey();
    registerProviderKey('agent.prompt-key', key);
    processSecrets.register('earlier.pin', 'order-7c3e9a41b2');
    expect(redactProviderKeys(`use ${key} for order-7c3e9a41b2`)).toBe('use <secret:agent.prompt-key> for order-7c3e9a41b2');
    expect(redactSecrets('order-7c3e9a41b2')).toBe('<secret:earlier.pin>');
  });

  it('leaves a registered value shorter than 20 characters alone, and takes one of exactly 20', () => {
    registerProviderKey('agent.short', 'zq7k2w9d4h6j1n3b5c8');
    registerProviderKey('agent.shortest', 'zq7k2w9d4h6j1n3b5c8f');
    expect(redactSecrets('zq7k2w9d4h6j1n3b5c8, zq7k2w9d4h6j1n3b5c8f')).toBe('zq7k2w9d4h6j1n3b5c8, <secret:agent.shortest>');
  });

  it('refuses a name a marker cannot spell, and takes one of letters, digits, underscores, dots, and dashes', () => {
    for (const name of ['', 'a>b']) expect(() => registerProviderKey(name, fakeKey()), name).toThrow(TypeError);
    const key = fakeKey();
    registerProviderKey('Agent_1.saved-key', key);
    expect(redactSecrets(key)).toBe('<secret:Agent_1.saved-key>');
  });

  it('registers the provider keys of an environment an agent starts with, and no other variable of it', () => {
    const key = fakeKey();
    const other = fakeKey();
    registerProviderKeys({ ANTHROPIC_API_KEY: key, PATH: other, OPENAI_API_KEY: undefined });
    expect(redactSecrets(`${key} ${other}`)).toBe(`<secret:ANTHROPIC_API_KEY> ${other}`);
  });

  it('redacts the secrets of the run too, for text an executor cuts before returning it', () => {
    registerStaticSecrets(new Map([['password', { name: 'password', purpose: 'password', value: 'run-secret-value-1187' }]]));
    expect(redactSecrets('typed run-secret-value-1187')).toBe('typed <secret:password>');
  });
});

describe('a verdict summary that is cut to its limit', () => {
  it('is redacted before the cut, so a key across the limit leaves no part of itself', async () => {
    const { validateVerdict } = await import('../../src/agent/act-validation.ts');
    const key = fakeKey();
    registerProviderKey('agent.key', key);
    const summary = `  ${'x'.repeat(1990)}${key} and more  `;
    const verdict = validateVerdict({ status: 'failed', summary }, 'probe', redactSecrets);
    expect(verdict.summary).toBe(`${'x'.repeat(1990)}<secret:ag`);
    expect(verdict.summary).not.toContain(key.slice(0, 10));
  });
});

describe('the ledger and what is beside it', () => {
  it('stands alone with nothing beside it', async () => {
    const { SecretLedger } = await import('../../src/internal/redact.ts');
    const ledger = new SecretLedger([['token', 'alone-secret-value-3391']]);
    expect(ledger.redact('alone-secret-value-3391')).toBe('<secret:token>');
    expect(ledger.redactsAnything).toBe(true);
    expect(ledger.redact('plain text stays as written')).toBe('plain text stays as written');
    expect(new SecretLedger().redactsAnything).toBe(false);
  });

  it('keeps two secrets apart whose name and value run together to the same text', async () => {
    const { SecretLedger } = await import('../../src/internal/redact.ts');
    const ledger = new SecretLedger([
      ['tok', 'enA-shared-value-1'],
      ['toke', 'nA-shared-value-1'],
    ]);
    expect(ledger.redact('enA-shared-value-1')).toBe('<secret:tok>');
  });

  it('sees a key and a shared secret that arrive together after it last redacted', () => {
    const ledger = sessionLedger(newSession(), NO_SECRETS);
    const key = fakeKey();
    expect(ledger.redact(key)).toBe(key);
    registerProviderKey('agent.late-key', key);
    sessionLedger(newSession(), new Map([['late', { name: 'late', purpose: 'generic-secret', value: 'late-shared-secret-5540' }]]) as never);
    expect(ledger.redact(`${key} late-shared-secret-5540`)).toBe('<secret:agent.late-key> <secret:late>');
  });

  it('sees a key registered after the static ledger last redacted', () => {
    const ledger = staticOutputLedger(new Map());
    const key = fakeKey();
    expect(ledger.redact(key)).toBe(key);
    registerProviderKey('agent.later-key', key);
    expect(ledger.redact(key)).toBe('<secret:agent.later-key>');
  });
});

describe('a process that has loaded no config yet', () => {
  it('redacts the keys of its environment, and its errors, from the moment the module loads', async () => {
    const key = fakeKey();
    vi.stubEnv('OPENROUTER_API_KEY', key);
    const errors = await import('../../src/internal/errors.ts');
    errors.setErrorRedactor(undefined);
    vi.resetModules();
    const fresh = await import('../../src/run/secrecy.ts');
    expect(fresh.processSecrets.redact(key)).toBe('<secret:OPENROUTER_API_KEY>');
    const serialized = errors.serializeError(new errors.ConfigurationError('INVALID_CONFIG', `config threw: ${key}`));
    expect(serialized.message).toBe('config threw: <secret:OPENROUTER_API_KEY>');
  });

  it('leaves the error redactor another copy of the package installed, which knows values this copy does not', async () => {
    const errors = await import('../../src/internal/errors.ts');
    errors.setErrorRedactor((text) => text.replaceAll('first-copy-value', '<secret:first>'));
    vi.resetModules();
    await import('../../src/run/secrecy.ts');
    const serialized = errors.serializeError(new errors.ConfigurationError('INVALID_CONFIG', 'quoted first-copy-value'));
    expect(serialized.message).toBe('quoted <secret:first>');
    errors.setErrorRedactor(undefined);
  });
});

describe('an error reported before any session', () => {
  it('goes through this process\'s secrets once a run registers them, whatever redactor was installed before', async () => {
    const errors = await import('../../src/internal/errors.ts');
    errors.setErrorRedactor((text) => text);
    registerStaticSecrets(new Map([['password', { name: 'password', purpose: 'password', value: 'run-secret-value-6642' }]]) as never);
    expect(errors.serializeError(new errors.ConfigurationError('INVALID_CONFIG', 'typed run-secret-value-6642')).message).toBe('typed <secret:password>');
  });

});
