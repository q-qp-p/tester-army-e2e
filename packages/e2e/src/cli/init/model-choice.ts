import * as clack from '@clack/prompts';
import { listModels, loadCatalog, type Catalog } from './catalog.ts';
import { DEFAULT_ENDPOINT, GATEWAYS, takesEndpoint, takesModel, validateEndpoint, type GatewayPreset } from './gateways.ts';
import { isCancelled } from './prompts.ts';
import type { ScaffoldModel } from './scaffold.ts';

export const DEFAULT_GATEWAY = 'vercel';

const VISIBLE_MODELS = 10;

interface ModelAnswers {
  readonly gateway?: string | undefined;
  readonly endpoint?: string | undefined;
  readonly model?: string | undefined;
  readonly yes: boolean;
}

export async function chooseModel(given: ModelAnswers, offered: readonly GatewayPreset[]): Promise<ScaffoldModel | undefined | symbol> {
  const gateways = given.gateway === undefined ? offered : GATEWAYS;
  const [first] = gateways;
  const id = given.gateway ?? await clack.select<string>({
    message: 'Which model for agent steps? No API key needed during setup.',
    initialValue: first !== undefined && (first.priority ?? 0) > 0 ? first.id : DEFAULT_GATEWAY,
    options: [
      ...gateways.map((gateway) => ({ value: gateway.id, label: gateway.label, hint: gateway.hint })),
      { value: 'none', label: 'Skip for now', hint: 'deterministic tests only; add a model later' },
    ],
  });
  if (isCancelled(id)) return id;
  const gateway = gateways.find((preset) => preset.id === id);
  if (gateway === undefined) {
    if (id !== 'none') throw new Error(`Unknown gateway ${id}; one of ${[...gateways.map((preset) => preset.id), 'none'].join(', ')}`);
    if (given.model !== undefined) clack.log.warn('Ignoring --model: no provider was chosen');
    return undefined;
  }

  let endpoint: string | undefined;
  if (takesEndpoint(gateway)) {
    const answer = given.endpoint ?? (given.yes ? DEFAULT_ENDPOINT : await clack.text({
      message: 'Base URL of the OpenAI-compatible API',
      placeholder: DEFAULT_ENDPOINT,
      validate: validateEndpoint,
    }));
    if (isCancelled(answer)) return answer;
    endpoint = answer.trim();
  }

  if (!takesModel(gateway)) {
    if (given.model !== undefined) clack.log.warn(`Ignoring --model: ${gateway.label} picks its own model; set it in e2e.config.ts`);
    return { gateway, ...(endpoint === undefined ? {} : { endpoint }) };
  }
  const model = given.model ?? (given.yes ? undefined : await pickModel(gateway));
  if (isCancelled(model)) return model;
  return { gateway, ...(endpoint === undefined ? {} : { endpoint }), ...(model === undefined ? {} : { model }) };
}

export async function offeredCatalog(): Promise<Catalog | symbol> {
  const interrupt = new AbortController();
  const spinner = clack.spinner({ onCancel: () => interrupt.abort() });
  spinner.start('Loading providers');
  const catalog = await loadCatalog(interrupt.signal);
  if (interrupt.signal.aborted) return clack.CANCEL_SYMBOL;
  spinner.clear();
  return catalog;
}

async function pickModel(gateway: GatewayPreset): Promise<string | undefined | symbol> {
  if (gateway.models === undefined) return undefined;
  const interrupt = new AbortController();
  const spinner = clack.spinner({ onCancel: () => interrupt.abort() });
  spinner.start(`Loading ${gateway.label} models`);
  let models: Awaited<ReturnType<typeof listModels>>;
  try {
    models = await listModels(gateway.models, interrupt.signal);
  } catch (cause) {
    if (interrupt.signal.aborted) return clack.CANCEL_SYMBOL;
    spinner.error(`Could not load the ${gateway.label} models (${cause instanceof Error ? cause.message : String(cause)}); using ${gateway.defaultModel}, change it in e2e.config.ts`);
    return undefined;
  }
  spinner.stop(`${gateway.label} serves ${models.length} models for agent steps`);
  if (models.length === 0) return undefined;
  const ordered = [...models.filter(({ id }) => id === gateway.defaultModel), ...models.filter(({ id }) => id !== gateway.defaultModel)];
  return clack.autocomplete<string>({
    message: 'Which model? Type to search, such as "claude sonnet".',
    options: ordered.map(({ id, name }) => ({ value: id, label: id, ...(name === undefined ? {} : { hint: name }) })),
    ...(ordered[0]?.id === gateway.defaultModel ? { initialValue: gateway.defaultModel } : {}),
    maxItems: VISIBLE_MODELS,
    filter: (search, option) => matchesEveryWord(search, `${option.value} ${option.hint ?? ''}`),
  });
}

function matchesEveryWord(search: string, text: string): boolean {
  const haystack = text.toLowerCase();
  return search.toLowerCase().split(/\s+/u).every((word) => haystack.includes(word));
}
