import type { ResolvedConfig } from '../config/resolve.ts';
import { MIN_SECRET_LENGTH, secretLength, validateRedactionValue } from '../config/secrets.ts';
import type { Engine } from '../engine/index.ts';
import type { TargetSession } from '../engine/surface.ts';
import { sharedSecretsBrand } from '../internal/brands.ts';
import { ConfigurationError, ensureErrorRedactor, setErrorRedactor } from '../internal/errors.ts';
import { isReadonlyArray } from '../internal/objects.ts';
import { realmSlot } from '../internal/realm-slot.ts';
import { createRedactor, SecretLedger, type SecretList, type SecretsBeside } from '../internal/redact.ts';
import { requireSecret, unavailableCode } from '../secrets.ts';
import type { Secret } from '../types.ts';

export function pixelsProvenMasked(redaction: { readonly secureNodeCount: number; readonly maskedRegionCount: number }): boolean {
  return redaction.maskedRegionCount >= redaction.secureNodeCount;
}

interface SharedSecrets {
  readonly values: Map<string, { readonly entry: readonly [string, string]; owners: number }>;
  revision: number;
}

const sharedSlot = realmSlot<SharedSecrets>(sharedSecretsBrand);

function shared(): SharedSecrets {
  return sharedSlot.getOrCreate(globalThis, () => ({ values: new Map(), revision: 0 }));
}

interface Sharing {
  readonly add: (name: string, value: string) => void;
  readonly withdraw: () => void;
}

function share(entries: SecretList): Sharing {
  const state = shared();
  const mine = new Set<string>();
  let withdrawn = false;
  const add = (name: string, value: string): void => {
    const key = `${name}\0${value}`;
    if (withdrawn || mine.has(key)) return;
    mine.add(key);
    const held = state.values.get(key);
    if (held !== undefined) {
      held.owners += 1;
      return;
    }
    state.values.set(key, { entry: [name, value], owners: 1 });
    state.revision += 1;
  };
  for (const [name, value] of entries) add(name, value);
  return {
    add,
    withdraw: () => {
      withdrawn = true;
      for (const key of mine) {
        const held = state.values.get(key);
        if (held === undefined) continue;
        held.owners -= 1;
        if (held.owners > 0) continue;
        state.values.delete(key);
        state.revision += 1;
      }
      mine.clear();
    },
  };
}

export const PROVIDER_KEY_VARIABLES: readonly string[] = [
  'AIHUBMIX_API_KEY',
  'AIMLAPI_API_KEY',
  'AI_GATEWAY_API_KEY',
  'ALIBABA_API_KEY',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_AWS_API_KEY',
  'AWS_BEARER_TOKEN_BEDROCK',
  'AZURE_API_KEY',
  'BASETEN_API_KEY',
  'CENCORI_API_KEY',
  'CEREBRAS_API_KEY',
  'CHEAPER_INFERENCE_API_KEY',
  'CLARIFAI_PAT',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CODEX_API_KEY',
  'COHERE_API_KEY',
  'CRUSOE_API_KEY',
  'DEEPINFRA_API_KEY',
  'DEEPSEEK_API_KEY',
  'FIREWORKS_API_KEY',
  'FRIENDLI_TOKEN',
  'GEMINI_API_KEY',
  'GMI_CLOUD_APIKEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'GROQ_API_KEY',
  'HELICONE_API_KEY',
  'HUGGINGFACE_API_KEY',
  'INFERENCE_KEY',
  'INTERFAZE_API_KEY',
  'LLM_API_KEY',
  'MINIMAX_API_KEY',
  'MISTRAL_API_KEY',
  'MODELRUSH_API_KEY',
  'MOONSHOT_API_KEY',
  'NEARAI_API_KEY',
  'NEON_AI_GATEWAY_TOKEN',
  'NIM_API_KEY',
  'OLLM_API_KEY',
  'OPENAI_API_KEY',
  'OPENCODE_API_KEY',
  'OPENROUTER_API_KEY',
  'RUNPOD_API_KEY',
  'SAMBANOVA_API_KEY',
  'TELNYX_API_KEY',
  'TOGETHER_API_KEY',
  'VERCEL_OIDC_TOKEN',
  'WINDSURF_API_KEY',
  'XAI_API_KEY',
  'ZAI_API_KEY',
  'ZHIPU_API_KEY',
];

const MIN_PROVIDER_KEY_LENGTH = 20;

const MAX_PROVIDER_KEY_LENGTH = 8192;

const PROVIDER_KEY_NAME = /^[A-Za-z0-9_.-]+$/;

interface ProviderKeys {
  readonly values: Map<string, readonly [string, string]>;
  readonly refused: Set<string>;
}

const providerKeySlot = realmSlot<ProviderKeys>('e2e.providerKeys.v1');

function providerKeys(): ProviderKeys {
  return providerKeySlot.getOrCreate(globalThis, () => ({ values: new Map(), refused: new Set() }));
}

/**
 * Makes every ledger in the process redact `value` as `<secret:name>` from
 * now on: a key a model provider or an agent signs in with, which is not a
 * secret of the app. Trimmed, as a provider reads it. A value shorter than
 * `MIN_PROVIDER_KEY_LENGTH` or longer than `MAX_PROVIDER_KEY_LENGTH` is left
 * alone, as is one no pattern can be built for, and one that is no string,
 * as an unset variable is. `name`
 * is what the marker shows: letters, digits, `_`, `.`, and `-`.
 */
export function registerProviderKey(name: string, value: string | null | undefined): void {
  if (!PROVIDER_KEY_NAME.test(name)) {
    throw new TypeError(`registerProviderKey: the name ${JSON.stringify(name)} must be letters, digits, "_", ".", or "-"`);
  }
  registerKey(name, value);
}

function registerKey(name: string, value: string | null | undefined): void {
  if (typeof value !== 'string') return;
  const key = value.trim();
  const length = secretLength(key);
  if (length < MIN_PROVIDER_KEY_LENGTH || length > MAX_PROVIDER_KEY_LENGTH) return;
  const state = providerKeys();
  const id = `${name}\0${key}`;
  if (state.values.has(id) || state.refused.has(id)) return;
  try {
    createRedactor([[name, key]]);
  } catch {
    state.refused.add(id);
    return;
  }
  state.values.set(id, [name, key]);
}

/** Registers the provider keys `env` holds, under their variable names. */
export function registerProviderKeys(env: Readonly<Record<string, string | undefined>>): void {
  for (const name of PROVIDER_KEY_VARIABLES) registerKey(name, env[name]);
}

export const processSecretsBeside: SecretsBeside = {
  get revision() {
    return shared().revision + providerKeys().values.size;
  },
  values: () => [...shared().values.values()].map((held) => held.entry),
  providerKeys: () => [...providerKeys().values.values()],
};

const besideStatic: SecretsBeside = {
  get revision() {
    return providerKeys().values.size;
  },
  values: () => [],
  providerKeys: () => processSecretsBeside.providerKeys(),
};

export const processSecrets = new SecretLedger([], processSecretsBeside);

export function redactError(text: string): string {
  registerProviderKeys(process.env);
  return processSecrets.redact(text);
}

registerProviderKeys(process.env);
ensureErrorRedactor(redactError);

function staticEntries(secrets: ResolvedConfig['allSecrets']): SecretList {
  return [...secrets].flatMap(([name, { value }]) => (typeof value === 'string' ? [[name, value] as const] : []));
}

const staticLedgers = new WeakMap<ResolvedConfig['allSecrets'], SecretLedger>();

export function staticSecretLedger(secrets: ResolvedConfig['allSecrets']): Pick<SecretLedger, 'redact' | 'entries' | 'redactFragments' | 'containsSecret'> {
  return staticLedger(secrets);
}

function staticLedger(secrets: ResolvedConfig['allSecrets']): SecretLedger {
  let ledger = staticLedgers.get(secrets);
  if (ledger === undefined) {
    ledger = new SecretLedger(staticEntries(secrets));
    staticLedgers.set(secrets, ledger);
  }
  return ledger;
}

const providerKeyLedger = new SecretLedger([], besideStatic);

/**
 * `text` with every provider key the process knows replaced by its marker,
 * and nothing else: no value a test or a session learned, which a text built
 * outside any one test, such as a coding agent's prompt, may hold by chance.
 */
export function redactProviderKeys(text: string): string {
  return providerKeyLedger.redact(text);
}

const staticOutputLedgers = new WeakMap<ResolvedConfig['allSecrets'], SecretLedger>();

export function staticOutputLedger(secrets: ResolvedConfig['allSecrets']): Pick<SecretLedger, 'redact' | 'redactFragments'> {
  let ledger = staticOutputLedgers.get(secrets);
  if (ledger === undefined) {
    ledger = new SecretLedger(staticSecretLedger(secrets).entries(), besideStatic);
    staticOutputLedgers.set(secrets, ledger);
  }
  registerProviderKeys(process.env);
  return ledger;
}

export function registerEngineRedactions(engines: Iterable<Pick<Engine, 'redactions'>>, secrets?: ResolvedConfig['allSecrets']): void {
  for (const engine of engines) {
    if (engine.redactions === undefined) continue;
    if (typeof engine.redactions !== 'function') throw new ConfigurationError('INVALID_CONFIG', 'engine.redactions must be a function');
    const redactions = engine.redactions();
    if (!isReadonlyArray(redactions)) throw new ConfigurationError('INVALID_CONFIG', 'engine.redactions() must return an array');
    for (const entry of redactions) {
      if (typeof entry?.name !== 'string' || entry.name.trim() === '' || !isReadonlyArray(entry.values)) {
        throw new ConfigurationError('INVALID_CONFIG', 'engine.redactions() entries need a non-empty name and an array of values');
      }
      for (const value of entry.values) {
        validateRedactionValue(value, 'each engine.redactions() value');
        processSecrets.register(entry.name, value);
        if (secrets !== undefined) {
          staticLedger(secrets).register(entry.name, value);
          staticOutputLedgers.get(secrets)?.register(entry.name, value);
        }
      }
    }
  }
}

function seedProcess(secrets: ResolvedConfig['allSecrets']): SecretList {
  setErrorRedactor(redactError);
  registerProviderKeys(process.env);
  const entries = staticSecretLedger(secrets).entries();
  for (const [name, value] of entries) processSecrets.register(name, value);
  return entries;
}

export function registerStaticSecrets(secrets: ResolvedConfig['allSecrets']): void {
  share(seedProcess(secrets));
}

const launchSharing = new WeakMap<ResolvedConfig['allSecrets'], Sharing>();

export function shareLaunchSecrets(secrets: ResolvedConfig['allSecrets']): () => void {
  const owner = share(seedProcess(secrets));
  launchSharing.set(secrets, { add: owner.add, withdraw: () => undefined });
  return owner.withdraw;
}

const sharingByLedger = new WeakMap<SecretLedger, Sharing>();

function learn(ledger: SecretLedger, name: string, value: string): void {
  if (ledger.register(name, value)) sharingByLedger.get(ledger)?.add(name, value);
  processSecrets.register(name, value);
}

export async function resolveSecretValue(
  secret: Secret,
  store: Pick<ResolvedConfig, 'credentials' | 'secrets' | 'allSecrets'>,
  ledger: SecretLedger,
): Promise<string> {
  const registered = requireSecret(secret, store);
  const value = registered.value;
  const plaintext = typeof value === 'function' ? await value() : value;
  if (typeof plaintext !== 'string' || secretLength(plaintext) < MIN_SECRET_LENGTH) {
    throw new ConfigurationError(
      unavailableCode(secret),
      `secret "${secret.name}" provider did not return a string of at least ${MIN_SECRET_LENGTH} characters (code points)`,
    );
  }
  learn(ledger, secret.name, plaintext);
  return plaintext;
}

const ledgerBySession = new WeakMap<TargetSession, SecretLedger>();

export function sessionLedger(
  session: TargetSession,
  secrets: ResolvedConfig['allSecrets'],
): SecretLedger {
  let ledger = ledgerBySession.get(session);
  if (ledger === undefined) {
    const own = seedProcess(secrets);
    ledger = new SecretLedger(own, processSecretsBeside);
    sharingByLedger.set(ledger, launchSharing.get(secrets) ?? share(own));
    ledgerBySession.set(session, ledger);
  }
  return ledger;
}

export function releaseSessionLedger(session: TargetSession): void {
  const ledger = ledgerBySession.get(session);
  if (ledger !== undefined) sharingByLedger.get(ledger)?.withdraw();
}

export function redactForSession(
  session: TargetSession | undefined,
  secrets: ResolvedConfig['allSecrets'],
  text: string,
): string {
  return session === undefined ? processSecrets.redact(text) : sessionLedger(session, secrets).redact(text);
}

export type SavedSecrets = readonly (readonly [string, string])[];

export function carriedSecrets(ledger: SecretLedger, secrets: ResolvedConfig['allSecrets']): SavedSecrets {
  const known = staticSecretLedger(secrets).entries();
  return ledger.entries().filter(([name, value]) => !known.some(([key, fixed]) => key === name && fixed === value));
}

export function adoptSecrets(ledger: SecretLedger, saved: SavedSecrets): void {
  for (const [name, value] of saved) learn(ledger, name, value);
}
