import { USER_AGENT } from '@e2e-dev/core/lib/internal/client-identity';
import { isRecord } from '@e2e-dev/core/lib/internal/objects';
import { GATEWAYS, parseGateways, type GatewayPreset } from './gateways.ts';
import { OBSERVABILITY, parseObservability, type ObservabilityPreset } from './observability.ts';

const CATALOG_URL = 'https://raw.githubusercontent.com/e2e-inc/e2e/main/packages/e2e/providers.json';
const CATALOG_TIMEOUT_MS = 2500;
const MODELS_TIMEOUT_MS = 10_000;
const MODEL_ID = /^[\w.:/@+~-]+$/u;

async function fetchJson(url: string, timeout: number, signal: AbortSignal | undefined): Promise<unknown> {
  const limit = AbortSignal.timeout(timeout);
  const response = await fetch(url, {
    headers: { 'user-agent': USER_AGENT, accept: 'application/json' },
    signal: signal === undefined ? limit : AbortSignal.any([signal, limit]),
  });
  if (!response.ok) throw new Error(`${new URL(url).host} answered ${response.status}`);
  return response.json();
}

interface Ranked {
  readonly id: string;
  readonly label: string;
  readonly priority?: number;
}

function merge<Preset extends Ranked>(shipped: readonly Preset[], latest: readonly Preset[]): readonly Preset[] {
  const name = (preset: Preset): string => preset.label.trim().toLowerCase();
  const added = latest.filter((fetched) => !shipped.some((bundled) => bundled.id === fetched.id || name(bundled) === name(fetched)));
  return [...shipped, ...added].toSorted((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
}

export interface Catalog {
  readonly gateways: readonly GatewayPreset[];
  readonly observability: readonly ObservabilityPreset[];
}

export async function loadCatalog(signal?: AbortSignal): Promise<Catalog> {
  let latest: unknown;
  try {
    latest = await fetchJson(CATALOG_URL, CATALOG_TIMEOUT_MS, signal);
  } catch {
    latest = undefined;
  }
  return {
    gateways: merge(GATEWAYS, parseGateways(latest, true)),
    observability: merge(OBSERVABILITY, parseObservability(latest, true)),
  };
}

export interface ListedModel {
  readonly id: string;
  readonly name?: string;
}

function modelInputs(entry: Record<string, unknown>): unknown {
  if (isRecord(entry['modalities'])) return entry['modalities']['input'];
  if (isRecord(entry['architecture'])) return entry['architecture']['input_modalities'];
  return undefined;
}

export async function listModels(url: string, signal?: AbortSignal): Promise<ListedModel[]> {
  const body = await fetchJson(url, MODELS_TIMEOUT_MS, signal);
  const data = isRecord(body) ? body['data'] : undefined;
  if (!Array.isArray(data)) throw new Error(`${new URL(url).host} sent no model list`);
  const models = data.flatMap((entry: unknown): (ListedModel & { readonly date: number })[] => {
    if (!isRecord(entry)) return [];
    const { id, name, type, supported_parameters: parameters, endpoints, released, created } = entry;
    if (typeof id !== 'string' || !MODEL_ID.test(id)) return [];
    if (typeof type === 'string' && type !== 'language') return [];
    if (Array.isArray(parameters) && !parameters.includes('tools')) return [];
    const inputs = modelInputs(entry);
    if (Array.isArray(inputs) && !inputs.includes('image')) return [];
    if (Array.isArray(endpoints) && !endpoints.some((endpoint) => typeof endpoint === 'string' && endpoint.endsWith('/chat/completions'))) return [];
    const date = [released, created].find((value) => typeof value === 'number') ?? 0;
    return [{ id, date, ...(typeof name === 'string' && name !== id ? { name } : {}) }];
  });
  return models.toSorted((a, b) => b.date - a.date).map(({ date: _date, ...model }) => model);
}
