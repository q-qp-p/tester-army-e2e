import { readdirSync, readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const PACKAGES = fileURLToPath(new URL('../../../', import.meta.url));

interface Manifest {
  readonly name: string;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
  readonly peerDependenciesMeta?: Readonly<Record<string, { readonly optional?: boolean }>>;
}

interface Scope {
  readonly dir: string;
  readonly optionalPeerHomes: Readonly<Record<string, readonly string[]>>;
}

const SCOPES: readonly Scope[] = [
  {
    dir: 'e2e',
    optionalPeerHomes: {
      ai: [],
      '@e2e-dev/otel': ['run/ai-trace.ts'],
      '@ai-sdk/anthropic': ['oauth/opencode-console.ts'],
      '@ai-sdk/google': ['oauth/opencode-console.ts'],
      '@ai-sdk/openai': ['expect/video-review.ts', 'oauth/chatgpt.ts', 'oauth/copilot.ts', 'oauth/opencode-console.ts'],
      '@ai-sdk/openai-compatible': ['oauth/copilot.ts', 'oauth/opencode-console.ts'],
      '@ai-sdk/xai': ['oauth/grok.ts'],
    },
  },
  { dir: 'web', optionalPeerHomes: { e2e: ['runner-test.ts'] } },
  { dir: 'mobile', optionalPeerHomes: { ai: [], e2e: ['runner-test.ts'] } },
  { dir: 'github', optionalPeerHomes: {} },
  { dir: 'otel', optionalPeerHomes: {} },
  { dir: 'core', optionalPeerHomes: { ai: ['agent/ai-sdk.ts'] } },
];

const QUOTED = /\/\*[\s\S]*?\*\/|`(?:[^`\\]|\\[\s\S])*`|\/\/.*/g;
const STATIC = /^\s*(?:import|export)\s+(type\s+)?(?:(?:\{[^}]*\}|\*(?:\s+as\s+\w+)?|\w+(?:\s*,\s*(?:\{[^}]*\}|\*\s+as\s+\w+))?)\s+from\s+)?['"]([^'"]+)['"]/gm;
const DYNAMIC = /(typeof\s+)?\bimport\(\s*['"]([^'"]+)['"]\s*\)/g;

interface ValueImport {
  readonly specifier: string;
  readonly text: string;
}

function valueImports(source: string): ValueImport[] {
  const code = source.replace(QUOTED, ' ');
  const found: ValueImport[] = [];
  for (const match of code.matchAll(STATIC)) {
    if (match[1] === undefined) found.push({ specifier: match[2]!, text: match[0].trim() });
  }
  for (const match of code.matchAll(DYNAMIC)) {
    if (match[1] === undefined) found.push({ specifier: match[2]!, text: match[0] });
  }
  return found;
}

function packageOf(specifier: string): string {
  const segments = specifier.split('/');
  return segments.slice(0, specifier.startsWith('@') ? 2 : 1).join('/');
}

function sourceFiles(src: string): string[] {
  return readdirSync(src, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
    .map((entry) => path.relative(src, path.join(entry.parentPath, entry.name)))
    .toSorted();
}

function manifestOf(scope: Scope): Manifest {
  return JSON.parse(readFileSync(path.join(PACKAGES, scope.dir, 'package.json'), 'utf8')) as Manifest;
}

function objection(scope: Scope, manifest: Manifest, file: string, specifier: string): string | undefined {
  if (specifier.startsWith('./') || specifier.startsWith('../') || specifier.startsWith('node:')) return undefined;
  const name = packageOf(specifier);
  if (builtinModules.includes(name)) return `${name} is a builtin; import it as node:${name}`;
  if (manifest.dependencies?.[name] !== undefined) return undefined;
  if (manifest.peerDependencies?.[name] === undefined) return `${name} is neither a dependency nor a peer of ${manifest.name}`;
  const homes = scope.optionalPeerHomes[name];
  if (homes === undefined || homes.includes(file)) return undefined;
  return homes.length === 0 ? `${name} is an optional peer of ${manifest.name}; import its types only` : `${name} is an optional peer of ${manifest.name}; load it from ${homes.join(', ')} only`;
}

function offenders(scope: Scope): string[] {
  const manifest = manifestOf(scope);
  const src = path.join(PACKAGES, scope.dir, 'src');
  const out: string[] = [];
  for (const file of sourceFiles(src)) {
    for (const { specifier, text } of valueImports(readFileSync(path.join(src, file), 'utf8'))) {
      const why = objection(scope, manifest, file, specifier);
      if (why !== undefined) out.push(`${scope.dir}/src/${file}: ${text} (${why})`);
    }
  }
  return out;
}

describe.each(SCOPES)('packages/$dir/src', (scope) => {
  it('loads at runtime only what its manifest declares, optional peers from their one home', () => {
    expect(offenders(scope), 'declare the dependency, or import types only').toEqual([]);
  });

  it('names where every optional peer is loaded from', () => {
    const optional = Object.entries(manifestOf(scope).peerDependenciesMeta ?? {})
      .filter(([, meta]) => meta.optional === true)
      .map(([name]) => name)
      .toSorted();
    expect(Object.keys(scope.optionalPeerHomes).toSorted()).toEqual(optional);
  });
});

describe('the ai package', () => {
  it('is reached at runtime only through the lazy loader', () => {
    const loader = readFileSync(path.join(PACKAGES, 'core/src/agent/ai-sdk.ts'), 'utf8');
    const packages = valueImports(loader).filter((found) => !found.specifier.startsWith('.'));
    expect(packages).toEqual([{ specifier: 'ai', text: "import('ai')" }]);
  });
});

function staticImports(source: string): string[] {
  const code = source.replace(QUOTED, ' ');
  return [...code.matchAll(STATIC)].filter((match) => match[1] === undefined).map((match) => match[2]!);
}

const CORE_ENTRIES: Readonly<Record<string, string>> = { '@e2e-dev/core': 'core/index.ts', '@e2e-dev/core/agent': 'core/agent.ts', '@e2e-dev/core/engine': 'engine/index.ts' };

function sourceModule(dir: string, file: string, specifier: string): string | undefined {
  if (specifier.startsWith('.')) return path.join(dir, path.normalize(path.join(path.dirname(file), specifier)));
  if (specifier.startsWith('@e2e-dev/core/lib/')) return path.join('core', `${specifier.slice('@e2e-dev/core/lib/'.length)}.ts`);
  const entry = CORE_ENTRIES[specifier];
  return entry === undefined ? undefined : path.join('core', entry);
}

function startupGraph(dir: string, entry: string): { readonly modules: readonly string[]; readonly reached: Map<string, string[]> } {
  const start = path.join(dir, entry);
  const chains = new Map<string, string[]>([[start, [start]]]);
  const reached = new Map<string, string[]>();
  const queue = [start];
  for (const module of queue) {
    const chain = chains.get(module)!;
    const [owner, ...rest] = module.split(path.sep);
    const file = rest.join(path.sep);
    for (const specifier of staticImports(readFileSync(path.join(PACKAGES, owner!, 'src', file), 'utf8'))) {
      const next = sourceModule(owner!, file, specifier);
      if (next !== undefined) {
        if (chains.has(next)) continue;
        chains.set(next, [...chain, next]);
        queue.push(next);
      } else if (!specifier.startsWith('node:')) {
        const name = packageOf(specifier);
        if (!reached.has(name)) reached.set(name, [...chain, name]);
      }
    }
  }
  return { modules: queue, reached };
}

const STARTUP: readonly { readonly dir: string; readonly entry: string; readonly lazy: readonly string[] }[] = [
  { dir: 'e2e', entry: 'cli/index.ts', lazy: ['@modelcontextprotocol/server', '@clack/prompts', 'zod', '@swc/anyfiles-image', 'yaml', 'toml-eslint-parser'] },
  { dir: 'e2e', entry: 'cli/step-control.ts', lazy: ['zod'] },
  { dir: 'e2e', entry: 'runner.ts', lazy: ['@modelcontextprotocol/server', '@clack/prompts', 'zod', 'commander', '@swc/anyfiles-image'] },
  { dir: 'e2e', entry: 'run/worker/entry.ts', lazy: ['@modelcontextprotocol/server', '@clack/prompts', 'zod', 'commander', '@swc/anyfiles-image'] },
  { dir: 'e2e', entry: 'run/worker/main.ts', lazy: ['@modelcontextprotocol/server', '@clack/prompts', 'zod', 'commander', '@swc/anyfiles-image'] },
  { dir: 'e2e', entry: 'index.ts', lazy: ['@swc/anyfiles-image', '@vitest/expect'] },
  { dir: 'acp', entry: 'index.ts', lazy: ['@agentclientprotocol/sdk', '@modelcontextprotocol/server'] },
  { dir: 'limrun', entry: 'index.ts', lazy: ['@limrun/api'] },
  { dir: 'argent-cloud', entry: 'index.ts', lazy: ['agent-device'] },
  { dir: 'core', entry: 'core/index.ts', lazy: ['@swc/anyfiles-image', 'ai', 'zod'] },
];

it('loads native review and video preparation only when explicitly requested', () => {
  const { modules } = startupGraph('e2e', 'index.ts');
  expect(modules).not.toContain(path.join('e2e', 'expect', 'video-review.ts'));
  expect(modules).not.toContain(path.join('e2e', 'expect', 'video-media.ts'));
});

it('imports the engine API without loading the step recorder', () => {
  const { modules } = startupGraph('core', 'engine/index.ts');
  expect(modules).not.toContain(path.join('core', 'run', 'steps.ts'));
});

it('keeps step recording and locator actions out of the CLI and runner startup paths', () => {
  expect(startupGraph('e2e', 'cli/index.ts').modules).not.toContain(path.join('core', 'run', 'steps.ts'));
  expect(startupGraph('e2e', 'runner.ts').modules).not.toContain(path.join('core', 'locator', 'screen.ts'));
});

it('imports the CLI, runner, and worker without loading the agent loop or held-test tools', () => {
  for (const entry of ['cli/index.ts', 'runner.ts', 'run/worker/main.ts']) {
    const { modules } = startupGraph('e2e', entry);
    expect(modules, entry).not.toContain(path.join('e2e', 'cli', 'init', 'flags.ts'));
    expect(modules, entry).not.toContain(path.join('core', 'agent', 'index.ts'));
    expect(modules, entry).not.toContain(path.join('e2e', 'run', 'worker', 'held-test-tools.ts'));
  }
});

describe.each(STARTUP)('importing packages/$dir/src/$entry', ({ dir, entry, lazy }) => {
  it(`loads none of ${lazy.join(', ')} until the code that needs it runs`, () => {
    const { reached } = startupGraph(dir, entry);
    const loaded = lazy.flatMap((name) => (reached.has(name) ? [reached.get(name)!.join(' > ')] : []));
    expect(loaded, 'import it with `await import()` in the function that uses it').toEqual([]);
  });

  it('is scanned: its static imports reach some module or package at all', () => {
    const { modules, reached } = startupGraph(dir, entry);
    expect(modules.length + reached.size).toBeGreaterThan(1);
  });
});

describe('the scan', () => {
  const specifiers = (source: string) => valueImports(source).map((found) => found.specifier);

  it('tells runtime imports from type imports, comments, and template text', () => {
    expect(specifiers("import { asSchema, type Tool } from 'ai';")).toEqual(['ai']);
    expect(specifiers("import ai from 'ai';\nexport * from 'ai';\nexport { tool } from 'ai';")).toEqual(['ai', 'ai', 'ai']);
    expect(specifiers("import 'tsx/esm/api';")).toEqual(['tsx/esm/api']);
    expect(specifiers("const sdk = await import('ai');")).toEqual(['ai']);
    expect(specifiers("import type { Tool } from 'ai';")).toEqual([]);
    expect(specifiers("export type { Tool } from 'ai';")).toEqual([]);
    expect(specifiers("type Sdk = typeof import('ai');")).toEqual([]);
    expect(specifiers(`  import: "import { gateway } from 'ai';",`)).toEqual([]);
    expect(specifiers("`import a provider, e.g. gateway('x') from 'ai'`")).toEqual([]);
    expect(specifiers("/** Loads `ai` once: `await import('ai')`. */\nimport { slot } from './slot.ts';")).toEqual(['./slot.ts']);
    expect(specifiers("// falls back to import('ai')\nimport { z } from 'zod';")).toEqual(['zod']);
    expect(specifiers("const example = `import { test } from '@e2e-dev/web';\nimport { expect } from 'e2e';\n`;")).toEqual([]);
  });

  it('counts a list of type specifiers as a runtime import, since the output keeps `import {} from`', () => {
    expect(specifiers("import { type Tool, type ToolSet } from 'ai';")).toEqual(['ai']);
    expect(specifiers("import { type Tool } from 'ai';")).toEqual(['ai']);
    expect(staticImports("import { type Browser } from 'playwright-core';")).toEqual(['playwright-core']);
    expect(staticImports("import type { Browser } from 'playwright-core';")).toEqual([]);
  });

  it('objects to a devDependency, a bare builtin, and an optional peer outside its home', () => {
    const scope = (dir: string): Scope => SCOPES.find((candidate) => candidate.dir === dir)!;
    const e2e = scope('e2e');
    const manifest = manifestOf(e2e);
    expect(objection(e2e, manifest, 'run/runner.ts', 'node:path')).toBeUndefined();
    expect(objection(e2e, manifest, 'run/runner.ts', '../internal/git.ts')).toBeUndefined();
    expect(objection(e2e, manifest, 'run/runner.ts', 'commander')).toBeUndefined();
    expect(objection(e2e, manifest, 'run/runner.ts', '@e2e-dev/core/lib/run/steps')).toBeUndefined();
    expect(objection(e2e, manifest, 'run/runner.ts', 'ai')).toBe('ai is an optional peer of e2e; import its types only');
    expect(objection(e2e, manifest, 'run/runner.ts', 'path')).toBe('path is a builtin; import it as node:path');
    expect(objection(e2e, manifest, 'run/runner.ts', 'playwright')).toBe('playwright is neither a dependency nor a peer of e2e');
    expect(objection(e2e, manifest, 'run/runner.ts', '@e2e-dev/web')).toBe('@e2e-dev/web is neither a dependency nor a peer of e2e');
    const core = scope('core');
    expect(objection(core, manifestOf(core), 'agent/ai-sdk.ts', 'ai')).toBeUndefined();
    expect(objection(core, manifestOf(core), 'run/steps.ts', 'ai')).toBe('ai is an optional peer of @e2e-dev/core; load it from agent/ai-sdk.ts only');
    expect(objection(core, manifestOf(core), 'run/steps.ts', 'e2e')).toBe('e2e is neither a dependency nor a peer of @e2e-dev/core');
    const mobile = scope('mobile');
    expect(objection(mobile, manifestOf(mobile), 'tools.ts', 'ai')).toBe('ai is an optional peer of @e2e-dev/mobile; import its types only');
  });
});
