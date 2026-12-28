import path from 'node:path';
import { isPlainObject } from '@e2e-dev/core/lib/internal/options';
import { detectWorkspacePackageManager, readPackageManifest, type PackageManager } from './package-manager.ts';

export const RUNNER = 'e2e';
export const SCOPE = '@e2e-dev/';

export const DEPENDENCY_SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies'] as const;

interface Declaration {
  readonly dir: string;
  readonly manager: PackageManager;
  readonly spec: string | undefined;
}

function sectionSpecs(manifest: Record<string, unknown>, name: string): Record<(typeof DEPENDENCY_SECTIONS)[number], string | undefined> {
  const spec = (section: (typeof DEPENDENCY_SECTIONS)[number]): string | undefined => {
    const dependencies = manifest[section];
    const value = isPlainObject(dependencies) ? dependencies[name] : undefined;
    return typeof value === 'string' ? value.trim() : undefined;
  };
  return { dependencies: spec('dependencies'), devDependencies: spec('devDependencies'), optionalDependencies: spec('optionalDependencies') };
}

function installedSpec(specs: ReturnType<typeof sectionSpecs>, manager: PackageManager): string | undefined {
  const { dependencies, devDependencies, optionalDependencies } = specs;
  const production = optionalDependencies ?? dependencies;
  if (production === undefined || devDependencies === undefined || production === devDependencies) return production ?? devDependencies;
  switch (manager) {
    case 'npm':
      return devDependencies;
    case 'pnpm':
      return production;
    case 'bun':
      if (optionalDependencies === undefined) return devDependencies;
      return dependencies === undefined ? optionalDependencies : undefined;
    case 'yarn':
      return undefined;
  }
}

export function declaringPackage(cwd: string, name: string, env: NodeJS.ProcessEnv = process.env): Declaration | undefined {
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    const manifest = readPackageManifest(dir);
    const specs = manifest === undefined ? undefined : sectionSpecs(manifest, name);
    if (specs !== undefined && Object.values(specs).some((spec) => spec !== undefined)) {
      const { manager } = detectWorkspacePackageManager(dir, env);
      return { dir, manager, spec: installedSpec(specs, manager) };
    }
    if (path.dirname(dir) === dir) return undefined;
  }
}
