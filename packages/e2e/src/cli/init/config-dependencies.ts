import path from 'node:path';
import { packageVersion } from '@e2e-dev/core/lib/internal/package-version';
import { aliasedFile } from '../../config/esm-hooks.ts';
import { oxcParser } from '../../config/typescript.ts';
import { installedPackage } from '../../internal/installed-package.ts';
import { execCommand, type PackageManager } from '../../internal/package-manager.ts';
import { parseVersion, specAccepts, specAdmitsAtLeast } from '../../internal/semver.ts';
import { getEnginePackages } from './engines.ts';
import { AI_DEPENDENCIES, GATEWAYS } from './gateways.ts';
import { declaredSpec, type PackageManifest } from './package.ts';
import { dependencyRange, siblingDependency } from './versions.ts';

const RUNNER_VERSION = packageVersion(import.meta.url, '../../../package.json', '0.0.0');

const PLAIN_STRING = /^(['"`])([^'"`\\$]+)\1$/u;

const PACKAGE_NAME = /^(@[^/]+\/[^/]+|[^@./][^/]*)(?:\/|$)/u;

function readImports(file: string, source: string): { readonly specifiers: string[]; readonly names: ReadonlySet<string> } {
  const { errors, module } = oxcParser().parseSync(file, source);
  const error = errors.find(({ severity }: { readonly severity: string }) => severity === 'Error');
  if (error !== undefined) throw new Error(`syntax error: ${error.message}`);
  return {
    specifiers: [
      ...module.staticImports.map((entry) => entry.moduleRequest.value),
      ...module.staticExports.flatMap((statement) => statement.entries.map((entry) => entry.moduleRequest?.value)),
      ...module.dynamicImports.map(({ moduleRequest }) => PLAIN_STRING.exec(source.slice(moduleRequest.start, moduleRequest.end))?.[2]),
    ].filter((specifier) => specifier !== undefined),
    names: new Set(module.staticImports.flatMap((entry) => entry.entries.map(({ importName }) => `${importName.name} from '${entry.moduleRequest.value}'`))),
  };
}

function importedDependencies(configPath: string, source: string): Readonly<Record<string, string>> {
  const imports = readImports(configPath, source);
  const specifiers = new Set(imports.specifiers.filter((specifier) => aliasedFile(specifier, configPath) === undefined));
  const packages = new Set([...specifiers].flatMap((specifier) => PACKAGE_NAME.exec(specifier)?.[1] ?? []));
  const engines = new Map(Object.entries(getEnginePackages()));
  const providers = new Map(GATEWAYS.flatMap((gateway) => Object.entries(gateway.dependencies)));
  const sdkProviders = new Set(GATEWAYS.filter((gateway) => gateway.field === 'model').flatMap((gateway) => Object.keys(gateway.dependencies)));
  const core = siblingDependency('@e2e-dev/core');

  const needed: Record<string, string> = {};
  for (const name of packages) {
    const range = engines.get(name) ?? providers.get(name);
    if (range !== undefined) needed[name] = range;
  }
  if ([...engines.keys()].some((name) => packages.has(name))) Object.assign(needed, core);
  const imported = GATEWAYS.map((gateway) => {
    const [, name, specifier] = /^import \{ (\w+) \} from '([^']+)';$/u.exec(gateway.import) ?? [];
    return { gateway, specifier, named: imports.names.has(`${name} from '${specifier}'`) };
  }).filter(({ specifier }) => specifier !== undefined && specifiers.has(specifier));
  const gateways = imported
    .filter(({ specifier, named }) => named || imported.filter((other) => other.specifier === specifier).length === 1)
    .map(({ gateway }) => gateway);
  for (const gateway of gateways) Object.assign(needed, gateway.dependencies);
  if (gateways.some((gateway) => gateway.field === 'model') || packages.has('ai') || [...sdkProviders].some((name) => packages.has(name))) {
    Object.assign(needed, AI_DEPENDENCIES);
  }
  return needed;
}

function isProjectRunner(cwd: string, declared: string): boolean {
  const running = parseVersion(RUNNER_VERSION);
  const satisfied = running === undefined ? undefined : specAccepts(declared, running);
  return satisfied ?? installedPackage(cwd, 'e2e')?.version === RUNNER_VERSION;
}

const CREATE_TEST_SINCE = parseVersion('0.27.0')!;

export function incompatiblePinnedRunner(manifest: PackageManifest): string | undefined {
  const declared = declaredSpec(manifest, 'e2e');
  if (declared === undefined) return undefined;
  if (specAdmitsAtLeast(declared, CREATE_TEST_SINCE) !== false) return undefined;
  const trimmed = declared.trim();
  if (trimmed === RUNNER_VERSION || trimmed === dependencyRange(RUNNER_VERSION)) return undefined;
  return declared;
}

export function missingConfigDependencies(input: {
  readonly cwd: string;
  readonly config: string;
  readonly source: string;
  readonly manifest: PackageManifest;
  readonly manager: PackageManager;
}): { readonly dependencies: Readonly<Record<string, string>>; readonly warning?: string } {
  const { cwd, config, manifest, manager } = input;
  let imported: Readonly<Record<string, string>>;
  try {
    imported = importedDependencies(path.join(cwd, config), input.source);
  } catch (cause) {
    return {
      dependencies: {},
      warning: `Could not read the imports of ${config}, so its packages were not checked against package.json: ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  }
  const missing = Object.entries(imported).filter(([name]) => declaredSpec(manifest, name) === undefined);
  const declared = declaredSpec(manifest, 'e2e');
  if (missing.length === 0 || declared === undefined || isProjectRunner(cwd, declared)) return { dependencies: Object.fromEntries(missing) };
  return {
    dependencies: {},
    warning: `${config} imports ${missing.map(([name]) => name).join(', ')}, which package.json lacks. Not added: package.json has e2e@${declared} and this is e2e ${RUNNER_VERSION}, whose ranges for them may not fit it. Run ${manager} install, then ${execCommand(manager, 'e2e init')}, for the project's own e2e to add them, or add them at versions that fit it.`,
  };
}
