import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';

const INSTALL_HOOKS = ['preinstall', 'install', 'postinstall'] as const;

interface Manifest {
  name: string;
  version?: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
}

interface InstallScript {
  readonly chain: string;
  readonly runs: string;
}

function readManifest(dir: string): Manifest {
  return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Manifest;
}

function locate(name: string, fromDir: string): string | undefined {
  for (let dir = fromDir; ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', name);
    if (existsSync(join(candidate, 'package.json'))) return realpathSync(candidate);
    if (dirname(dir) === dir) return undefined;
  }
}

function installRuns(dir: string, manifest: Manifest): string | undefined {
  const hooks = INSTALL_HOOKS.filter((hook) => manifest.scripts?.[hook] !== undefined);
  if (hooks.length > 0) return hooks.map((hook) => `${hook}: ${manifest.scripts![hook]}`).join('; ');
  return existsSync(join(dir, 'binding.gyp')) ? 'node-gyp rebuild (binding.gyp)' : undefined;
}

function installedDependencies(manifest: Manifest): [name: string, optional: boolean][] {
  const optional = new Set(Object.keys(manifest.optionalDependencies ?? {}));
  const peers = Object.keys(manifest.peerDependencies ?? {}).filter((name) => manifest.peerDependenciesMeta?.[name]?.optional !== true);
  const required = [...Object.keys(manifest.dependencies ?? {}), ...peers].filter((name) => !optional.has(name));
  return [
    ...[...new Set(required)].map((name): [string, boolean] => [name, false]),
    ...[...optional].map((name): [string, boolean] => [name, true]),
  ];
}

export function findInstallScripts(packageDir: string): InstallScript[] {
  const root = readManifest(packageDir);
  const ownRuns = installRuns(packageDir, root);
  const found: InstallScript[] = ownRuns === undefined ? [] : [{ chain: root.name, runs: ownRuns }];
  const seen = new Set<string>([realpathSync(packageDir)]);
  const queue: { dir: string; manifest: Manifest; chain: string }[] = [{ dir: realpathSync(packageDir), manifest: root, chain: root.name }];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    for (const [name, optional] of installedDependencies(next.manifest)) {
      const dir = locate(name, next.dir);
      if (dir === undefined) {
        if (optional) continue;
        throw new Error(`${next.chain} > ${name} is not installed; run pnpm install`);
      }
      if (seen.has(dir)) continue;
      seen.add(dir);
      const manifest = readManifest(dir);
      const chain = `${next.chain} > ${manifest.name}@${manifest.version ?? '?'}`;
      const runs = installRuns(dir, manifest);
      if (runs !== undefined) found.push({ chain, runs });
      queue.push({ dir, manifest, chain });
    }
  }
  return found;
}
