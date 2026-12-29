import { readJson } from '@e2e-dev/core/lib/internal/package-version';
import { importedName, parseEntry, parseEntries, type CatalogEntry } from './gateways.ts';

export type ObservabilityPreset = CatalogEntry;

const REPORTER_CALL = /^(\w+)\(\)$/u;

function parsePreset(entry: Record<string, unknown>, fetched: boolean): ObservabilityPreset | undefined {
  const preset = parseEntry(entry, fetched, REPORTER_CALL);
  if (preset === undefined || REPORTER_CALL.exec(preset.expression)?.[1] !== importedName(preset.import)) return undefined;
  return preset;
}

export function parseObservability(document: unknown, fetched: boolean): ObservabilityPreset[] {
  return parseEntries(document, 'observability', (entry) => parsePreset(entry, fetched));
}

export const OBSERVABILITY: readonly ObservabilityPreset[] = parseObservability(readJson(import.meta.url, '../../../providers.json'), false);
