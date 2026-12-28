import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TRACE_SCHEMA_VERSION } from '@e2e-dev/core/lib/cache/trace';
import { withHint } from '@e2e-dev/core/lib/internal/errors';
import { isPlainObject } from '@e2e-dev/core/lib/internal/options';
import { packageVersion } from '@e2e-dev/core/lib/internal/package-version';
import { addDevDependencyCommand, detectPackageManager, detectWorkspacePackageManager, execCommand } from '../internal/package-manager.ts';
import { RUNNER, SCOPE } from '../internal/project-package.ts';
import { didYouMean, suggest } from '@e2e-dev/core/lib/internal/suggest';

export const RUNTIME_EXPORTS: readonly string[] = [
  'test',
  'describe',
  'beforeEach',
  'afterEach',
  'beforeAll',
  'afterAll',
  'createTest',
  'defineConfig',
  'defineService',
  'server',
  'expect',
  'credentials',
  'secrets',
  'unique',
  'AgentError',
  'isAgentError',
  'renderMarkdownReport',
  'foldLastRun',
];

const REMOVED_EXPORTS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  e2e: {
    BLOCKABLE_CODES:
      'BLOCKABLE_CODES was removed from e2e: a blocked verdict carries any code the errors reference marks blocked, and the set was never usable outside the runner',
    RUNTIME_CODES:
      "RUNTIME_CODES was removed from e2e: STEP_BUDGET_EXHAUSTED, STEP_TIMEOUT, and CANCELLED are the runtime's own codes, which an executor carries but never assigns",
    buildTraceEntry:
      `buildTraceEntry was removed from e2e: a CacheStore's read returns the trace its write received as entry: { schemaVersion: '${TRACE_SCHEMA_VERSION}', createdAt, payload }, with a UTC ISO timestamp in createdAt; the runner validates it`,
    readTraceEntry:
      'readTraceEntry was removed from e2e: a CacheStore returns the entry it stored as is, the runner validates it',
  },
  'e2e/agent': {
    createAgent:
      'createAgent was removed from e2e/agent: write its options as the agents entry itself: agents: { default: { model, system, tools } }',
    isDefinedTool:
      'isDefinedTool was removed from e2e/agent: pass what defineTool returns in the tools of an agents entry, config loading checks each one itself',
    toolAppliesTo:
      'toolAppliesTo was removed from e2e/agent: the built-in agent offers a defined tool only on the platforms its annotations name',
  },
};

interface Manifest {
  readonly path: string;
  readonly dir: string;
  readonly name: string | undefined;
  readonly version: string | undefined;
  readonly packageManager: string | undefined;
  readonly dependencies: ReadonlySet<string>;
}

export function explainModuleError(cause: unknown, importer: string): string {
  const built = bunBuildErrors(cause);
  const message = built ?? (cause instanceof Error ? cause.message : String(cause));
  const located = built === undefined ? `${message}${syntaxErrorLocation(cause, message)}` : message;
  return withHint(located, moduleErrorHint(message, cause, importer));
}

function bunBuildErrors(cause: unknown): string | undefined {
  const errors: readonly unknown[] = cause instanceof AggregateError ? cause.errors : [cause];
  const lines = errors.map((error) => {
    const position = (error as { position?: { file?: unknown; line?: unknown; column?: unknown } | null } | null)?.position;
    if (!(error instanceof Error) || typeof position?.file !== 'string' || typeof position.line !== 'number' || typeof position.column !== 'number') return undefined;
    return `${position.file}:${position.line}:${position.column}: ${error.message}`;
  });
  return lines.length > 0 && lines.every((line) => line !== undefined) ? lines.join('\n') : undefined;
}

function syntaxErrorLocation(cause: unknown, message: string): string {
  const source = syntaxErrorSource(cause);
  return source === undefined || message.includes(source.shown) ? '' : ` (${source.file}:${source.line})`;
}

function syntaxErrorSource(cause: unknown): { readonly shown: string; readonly file: string; readonly line: string } | undefined {
  if (!(cause instanceof SyntaxError)) return undefined;
  const located = /^(.+?):(\d+)\n/.exec(cause.stack ?? '');
  if (located === null) return undefined;
  const shown = located[1]!;
  return { shown, file: shown.startsWith('file:') ? fileURLToPath(shown) : shown, line: located[2]! };
}

function moduleErrorHint(message: string, cause: unknown, importer: string): string {
  const { code, specifier } = (cause ?? {}) as { code?: unknown; specifier?: unknown };
  if (code === 'ERR_MODULE_NOT_FOUND') {
    const missing = /Cannot find (?:package|module) '([^']+)'/.exec(message)?.[1];
    if (missing?.startsWith('#') === true) return packageImportHint(typeof specifier === 'string' ? specifier : missing, importer);
    if (missing !== undefined && /^[@~](?:\/|$)/.test(missing)) {
      return `${missing} looks like a tsconfig path alias: e2e applies "compilerOptions.paths" to TypeScript/JSX files only; check the mapping and that the target file exists, or use a relative import`;
    }
    if (missing !== undefined && !missing.startsWith('.') && !path.isAbsolute(missing)) {
      return missingPackageHint(packageNameOf(missing), importer);
    }
    return '';
  }
  if (code === 'ERR_PACKAGE_PATH_NOT_EXPORTED') {
    const match = /Package subpath '([^']+)' is not defined by "exports" in (.+?package\.json)/.exec(message);
    return match === null ? '' : subpathHint(match[1]!, match[2]!);
  }
  if (code === 'ERR_UNSUPPORTED_DIR_IMPORT') {
    return 'import a file directly (such as `./dir/index.ts`) instead of the directory';
  }
  if (code === 'ERR_UNSUPPORTED_ESM_URL_SCHEME') {
    if (/Received protocol '[a-z]:'/i.test(message)) {
      return 'on Windows, convert file paths with `pathToFileURL(filePath).href` from `node:url` before calling `import()`';
    }
    return '';
  }
  const cjsHint = commonJsErrorHint(message, cause);
  if (cjsHint !== '') return cjsHint;
  const missingExport = /The requested module '([^']+)' does not provide an export named '([^']+)'/.exec(message);
  if (missingExport !== null) {
    return versionMismatchHint(missingExport[1]!, cause, importer) ?? missingExportHint(missingExport[1]!, missingExport[2]!);
  }
  const bunMissingExport = /^Export named '([^']+)' not found in module '([^']+)'/.exec(message);
  return bunMissingExport === null ? '' : missingExportHint(ownEntrySpecifier(bunMissingExport[2]!) ?? bunMissingExport[2]!, bunMissingExport[1]!);
}

function versionMismatchHint(specifier: string, cause: unknown, importer: string): string | undefined {
  const file = syntaxErrorSource(cause)?.file;
  if (file === undefined || !file.split(path.sep).includes('node_modules') || !isE2EPackage(packageNameOf(specifier))) return undefined;
  const owner = nearestManifest(path.dirname(file));
  if (owner?.name?.startsWith(SCOPE) !== true) return undefined;
  const installed = owner.version === undefined ? owner.name : `${owner.name} ${owner.version}`;
  const project = nearestManifest(path.dirname(importer))?.dir ?? path.dirname(importer);
  const upgrade = execCommand(detectWorkspacePackageManager(project).manager, `e2e upgrade ${E2E_VERSION}`);
  return `${installed} does not match e2e ${E2E_VERSION}; update them together: in the folder whose package.json lists both versions, run ${upgrade}; if a catalog or another package.json sets one, edit it there`;
}

function isE2EPackage(name: string): boolean {
  return name === RUNNER || name.startsWith(SCOPE);
}

function commonJsErrorHint(message: string, cause: unknown): string {
  if (cause instanceof ReferenceError) {
    if (/\b(?:module|exports) is not defined\b/.test(message)) {
      return 'e2e runs configs and tests as ES modules: use `export default ...` or `export ...` instead of `module.exports`';
    }
    if (/\brequire is not defined\b/.test(message)) {
      return 'e2e runs files as ES modules: use `import ... from \'...\'` instead of `require(...)`';
    }
    if (/\b__(?:dirname|filename) is not defined\b/.test(message)) {
      return 'use `import.meta.dirname` (or `import.meta.filename`) in ES modules instead of `__dirname` / `__filename`';
    }
  }
  if (cause instanceof SyntaxError && (message.includes('Cannot use import statement outside a module') || message.includes("Unexpected token 'export'"))) {
    return 'add `"type": "module"` to package.json, or rename the file to `.ts` or `.mjs`';
  }
  return '';
}

const PACKAGE_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const E2E_VERSION = packageVersion(import.meta.url, '../../package.json', '0.0.0');

function ownEntrySpecifier(file: string): string | undefined {
  const entry = /^(?:dist|src)\/(.+)\.[jt]s$/.exec(path.relative(PACKAGE_ROOT, file).replaceAll('\\', '/'))?.[1];
  if (entry === 'index') return 'e2e';
  return entry === 'agent/public' ? 'e2e/agent' : undefined;
}

function packageImportHint(specifier: string, importer: string): string {
  const manifest = nearestManifest(path.dirname(importer));
  return `${specifier} is a package import: map it to a file under "imports" in ${manifest?.path ?? 'the nearest package.json'}`;
}

function packageNameOf(specifier: string): string {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]!;
}

function missingPackageHint(name: string, importer: string): string {
  const manifest = nearestManifest(path.dirname(importer));
  const manager = detectPackageManager(manifest?.dir ?? path.dirname(importer), manifest?.packageManager);
  if (manifest?.dependencies.has(name) === true) {
    return `${name} is declared in ${manifest.path} but is not installed: run ${manager} install`;
  }
  return `add it to the project: ${addDevDependencyCommand(manager, name)}`;
}

function subpathHint(subpath: string, manifestPath: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch {
    return '';
  }
  if (!isPlainObject(parsed)) return '';
  const name = typeof parsed['name'] === 'string' ? parsed['name'] : path.basename(path.dirname(manifestPath));
  const exported = parsed['exports'];
  const entries =
    typeof exported === 'object' && exported !== null && !Array.isArray(exported)
      ? Object.keys(exported).filter((key) => key.startsWith('.'))
      : ['.'];
  const specifiers = entries.map((entry) => (entry === '.' ? name : `${name}/${entry.slice(2)}`));
  const attempted = `${name}/${subpath.replace(/^\.\//, '')}`;
  return `${name} exports ${specifiers.join(', ')}${didYouMean(attempted, specifiers)}`;
}

function missingExportHint(specifier: string, exportName: string): string {
  const removed = REMOVED_EXPORTS[specifier]?.[exportName];
  if (removed !== undefined) return removed;
  if (specifier !== 'e2e') {
    if (!/^[A-Z]/.test(exportName)) return '';
    return `if ${exportName} is a type (an interface or a type alias), import it with import type { ${exportName} }: e2e compiles each file on its own, without type information, so an import of a type has to say so, as under TypeScript's isolatedModules; with emitDecoratorMetadata, the same holds for a type a decorated member's annotation names`;
  }
  const suggestion = suggest(exportName, RUNTIME_EXPORTS);
  if (suggestion !== undefined) return `did you mean "${suggestion}"?`;
  return /^[A-Z]/.test(exportName)
    ? `if ${exportName} is a type, import it with import type { ${exportName} } from 'e2e'`
    : `e2e exports ${RUNTIME_EXPORTS.join(', ')}`;
}

function nearestManifest(dir: string): Manifest | undefined {
  let current = dir;
  for (;;) {
    const manifestPath = path.join(current, 'package.json');
    if (existsSync(manifestPath)) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'));
        if (!isPlainObject(parsed)) return undefined;
        const dependencies = new Set<string>();
        for (const block of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
          const section = parsed[block];
          if (typeof section !== 'object' || section === null) continue;
          for (const name of Object.keys(section)) dependencies.add(name);
        }
        return {
          path: manifestPath,
          dir: current,
          name: typeof parsed['name'] === 'string' ? parsed['name'] : undefined,
          version: typeof parsed['version'] === 'string' ? parsed['version'] : undefined,
          packageManager: typeof parsed['packageManager'] === 'string' ? parsed['packageManager'] : undefined,
          dependencies,
        };
      } catch {
        return undefined;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}
