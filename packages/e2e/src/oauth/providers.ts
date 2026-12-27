import { createCodexProvider, type CodexLoginOptions } from './providers/openai.ts';
import { createCopilotProvider, type CopilotLoginOptions } from './providers/github-copilot.ts';
import { createOpencodeConsoleProvider } from './providers/opencode-console.ts';
import { createXaiProvider } from './providers/xai.ts';
import { PROVIDER_IDS } from './provider-ids.ts';
import { EnvCredentialStore, defaultCredentialStore } from './store.ts';
import type { CredentialStore, OAuthProvider } from './types.ts';

export interface LoginOptionsById {
  readonly openai: CodexLoginOptions;
  readonly 'github-copilot': CopilotLoginOptions;
  readonly 'opencode-console': Record<string, never>;
  readonly spacexsi: Record<string, never>;
}

export type ProviderId = keyof LoginOptionsById;

const PROVIDERS: Record<ProviderId, OAuthProvider> = {
  openai: createCodexProvider(),
  'github-copilot': createCopilotProvider(),
  'opencode-console': createOpencodeConsoleProvider(),
  spacexsi: createXaiProvider(),
};

export function isProviderId(id: string): id is ProviderId {
  return (PROVIDER_IDS as readonly string[]).includes(id);
}

export function getProvider(id: ProviderId): OAuthProvider {
  return PROVIDERS[id];
}

export function loginHint(id: ProviderId): string {
  const command = `run \`npx e2e login ${id}\``;
  const variable = PROVIDERS[id].apiKeyEnv;
  return variable === undefined ? command : `${command} or set ${variable}`;
}

export function apiKeyFor(id: ProviderId, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const variable = PROVIDERS[id].apiKeyEnv;
  const apiKey = variable === undefined ? undefined : env[variable]?.trim();
  return apiKey === '' ? undefined : apiKey;
}

export function credentialSource(id: ProviderId, store?: CredentialStore): { readonly store: CredentialStore; readonly loginHint: string } {
  const apiKey = apiKeyFor(id);
  if (apiKey === undefined) return { store: store ?? defaultCredentialStore(), loginHint: loginHint(id) };
  return {
    store: new EnvCredentialStore(JSON.stringify({ [id]: { access: apiKey, refresh: '', expires: 0 } })),
    loginHint: `check ${PROVIDERS[id].apiKeyEnv}`,
  };
}
