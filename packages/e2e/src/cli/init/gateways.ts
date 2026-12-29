import { isRecord } from '@e2e-dev/core/lib/internal/objects';
import { isLoopbackHost } from '@e2e-dev/core/lib/internal/urls';
import { packageVersion, readJson } from '@e2e-dev/core/lib/internal/package-version';
import { PROVIDER_KEY_VARIABLES } from '@e2e-dev/core/lib/run/secrecy';
import { compareVersions, parseVersion } from '../../internal/semver.ts';
import { getEnginePresets } from './engines.ts';
import { recordedSiblingRange, siblingDependency } from './versions.ts';

export const DEFAULT_ENDPOINT = 'http://127.0.0.1:11434/v1';

export const AI_DEPENDENCIES: Readonly<Record<string, string>> = { ai: '^7.0.0', zod: '^4.1.8' };

export interface CatalogEntry {
  readonly id: string;
  readonly label: string;
  readonly hint: string;
  readonly dependencies: Readonly<Record<string, string>>;
  readonly import: string;
  readonly comment: string;
  readonly keys?: readonly string[];
  readonly expression: string;
  readonly priority?: number;
}

export interface GatewayPreset extends CatalogEntry {
  readonly login?: string;
  readonly signIn?: string;
  readonly provider?: string;
  readonly sendsEmptyKey?: true;
  readonly field: 'model' | 'executor';
  readonly defaultModel?: string;
  readonly models?: string;
}

export const LINE_BREAK = /[\p{Cc}\p{Zl}\p{Zp}]/u;
const IMPORT_LINE = /^import \{ (\w+) \} from '([^']+)';$/u;
const GATEWAY_CALL = /^(\w+)\((?:\{model\})?\)$/u;
const RUNNER_VERSION = parseVersion(packageVersion(import.meta.url, '../../../package.json', '0.0.0'));

function isStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function runsSince(since: string): boolean {
  const version = parseVersion(since);
  return version !== undefined && (RUNNER_VERSION === undefined || compareVersions(version, RUNNER_VERSION) <= 0);
}

const PINNED_PACKAGE = /^(?:e2e|ai|zod)$/u;
const PACKAGE = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/u;
const RANGE = /^\^?\d+\.\d+\.\d+$/u;
const SCAFFOLD_NAMES = new Set(['defineConfig', 'server', 'ci', 'process']);
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/u;
const RESERVED = new Set(['arguments', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do', 'else', 'enum', 'eval', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if', 'implements', 'import', 'in', 'instanceof', 'interface', 'let', 'new', 'null', 'package', 'private', 'protected', 'public', 'return', 'static', 'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield']);

interface FetchedEntry {
  readonly import: string;
  readonly call: string | undefined;
  readonly dependencies: Readonly<Record<string, unknown>>;
  readonly keys: readonly string[];
  readonly since: string | undefined;
}

export function importedName(line: string): string | undefined {
  return IMPORT_LINE.exec(line)?.[1];
}

function isSibling(name: string): boolean {
  return name.startsWith('@e2e-dev/') && recordedSiblingRange(name) !== undefined;
}

function isPlainEntry(entry: FetchedEntry): boolean {
  const [, binding, specifier] = IMPORT_LINE.exec(entry.import) ?? [];
  if (binding === undefined || specifier === undefined || entry.call !== binding) return false;
  if (!IDENTIFIER.test(binding) || RESERVED.has(binding)) return false;
  if (SCAFFOLD_NAMES.has(binding) || getEnginePresets().some((engine) => engine.imports.some((line) => line.startsWith(`import { ${binding} }`)))) return false;
  const packages = Object.entries(entry.dependencies);
  const siblings = packages.filter(([name]) => isSibling(name));
  const others = packages.filter(([name]) => !isSibling(name));
  const ours = specifier.startsWith('e2e/') || isSibling(specifier);
  if (ours ? entry.since === undefined : siblings.length > 0) return false;
  if (!siblings.every(([, range]) => range === 'sibling')) return false;
  if (isSibling(specifier) && !Object.hasOwn(entry.dependencies, specifier)) return false;
  const requiredDependencies = specifier === 'ai' ? 0 : 1;
  if (ours ? others.length > 1 : others.length !== requiredDependencies) return false;
  return others.every(([name, range]) => (name === specifier || (ours && !name.startsWith('@e2e-dev/'))) && PACKAGE.test(name) && !PINNED_PACKAGE.test(name) && typeof range === 'string' && RANGE.test(range))
    && entry.keys.every((key) => PROVIDER_KEY_VARIABLES.includes(key));
}

function text(entry: Record<string, unknown>, key: string): string | undefined {
  const value = entry[key];
  return typeof value === 'string' && value !== '' ? value : undefined;
}

export function parseEntry(entry: Record<string, unknown>, fetched: boolean, call: RegExp): CatalogEntry | undefined {
  const [id, label, hint, comment, expression, importLine, since] = ['id', 'label', 'hint', 'comment', 'expression', 'import', 'since'].map((key) => text(entry, key));
  const { dependencies, keys, priority } = entry;
  if (id === undefined || label === undefined || hint === undefined) return undefined;
  if (comment === undefined || expression === undefined || importLine === undefined) return undefined;
  if (!/^[a-z0-9][a-z0-9-]*$/u.test(id) || id === 'none' || !IMPORT_LINE.test(importLine)) return undefined;
  if ([label, hint, comment].some((line) => LINE_BREAK.test(line))) return undefined;
  if (!isRecord(dependencies) || (keys !== undefined && !isStrings(keys))) return undefined;
  if (keys?.some((key) => !/^[A-Z_][A-Z0-9_]*$/u.test(key)) === true) return undefined;
  if (fetched && !isPlainEntry({ import: importLine, call: call.exec(expression)?.[1], dependencies, keys: keys ?? [], since })) return undefined;
  const ranges = Object.entries(dependencies).map(([name, range]) => [name, range === 'sibling' ? siblingDependency(name)[name] : range] as const);
  if (!ranges.every((pair): pair is readonly [string, string] => typeof pair[1] === 'string')) return undefined;
  if (since !== undefined && !runsSince(since)) return undefined;
  return {
    id,
    label,
    hint,
    dependencies: Object.fromEntries(ranges),
    import: importLine,
    comment,
    expression,
    ...(keys === undefined ? {} : { keys }),
    ...(typeof priority === 'number' && Number.isFinite(priority) ? { priority } : {}),
  };
}

function parsePreset(entry: Record<string, unknown>, fetched: boolean): GatewayPreset | undefined {
  const common = parseEntry(entry, fetched, GATEWAY_CALL);
  if (common === undefined) return undefined;
  const field = entry['field'] ?? 'model';
  const [login, provider, defaultModel, models, signIn] = ['login', 'provider', 'defaultModel', 'models', 'signIn'].map((key) => text(entry, key));
  if (defaultModel !== undefined && LINE_BREAK.test(defaultModel)) return undefined;
  if (field !== 'model' && field !== 'executor') return undefined;
  if (login !== undefined && !/^[a-z0-9-]+$/u.test(login)) return undefined;
  if (signIn !== undefined && !/^[a-z0-9-]+(?: [a-z0-9-]+)*$/u.test(signIn)) return undefined;
  if (fetched && (signIn !== undefined || login !== undefined)) return undefined;
  if (common.expression.includes('{model}') && defaultModel === undefined) return undefined;
  if (models !== undefined && !(URL.canParse(models) && new URL(models).protocol === 'https:')) return undefined;
  return {
    ...common,
    field,
    ...(login === undefined ? {} : { login }),
    ...(signIn === undefined ? {} : { signIn }),
    ...(provider === undefined ? {} : { provider }),
    ...(entry['sendsEmptyKey'] === true ? { sendsEmptyKey: true } : {}),
    ...(defaultModel === undefined ? {} : { defaultModel }),
    ...(models === undefined ? {} : { models }),
  };
}

export function parseEntries<Preset extends { readonly id: string }>(document: unknown, list: string, parse: (entry: Record<string, unknown>) => Preset | undefined): Preset[] {
  const entries = isRecord(document) ? document[list] : undefined;
  if (!Array.isArray(entries)) return [];
  const presets = new Map<string, Preset>();
  for (const preset of entries.flatMap((entry: unknown) => (isRecord(entry) ? parse(entry) ?? [] : []))) {
    if (!presets.has(preset.id)) presets.set(preset.id, preset);
  }
  return [...presets.values()];
}

export function parseGateways(document: unknown, fetched: boolean): GatewayPreset[] {
  return parseEntries(document, 'providers', (entry) => parsePreset(entry, fetched));
}

export const GATEWAYS: readonly GatewayPreset[] = parseGateways(readJson(import.meta.url, '../../../providers.json'), false);

export function takesEndpoint(preset: GatewayPreset): boolean {
  return preset.expression.includes('{endpoint}');
}

export function takesModel(preset: GatewayPreset): boolean {
  return preset.expression.includes('{model}');
}

export function renderExpression(preset: GatewayPreset, choice: { readonly model?: string | undefined; readonly endpoint?: string | undefined }): string {
  return preset.expression.replaceAll(/\{(model|endpoint)\}/gu, (_placeholder, name: string) =>
    quote(name === 'model' ? choice.model ?? preset.defaultModel ?? '' : choice.endpoint ?? DEFAULT_ENDPOINT));
}

export function validateEndpoint(value: string | undefined): string | undefined {
  const trimmed = value?.trim() ?? '';
  if (trimmed === '') return `Enter the base URL, e.g. ${DEFAULT_ENDPOINT}`;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return `Not a URL: ${trimmed}`;
  }
  if (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname))) return undefined;
  return 'Must use HTTPS unless the host is loopback';
}

function quote(value: string): string {
  return `'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;
}
