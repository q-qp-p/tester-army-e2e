import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { compileGlob, matchesGlob } from '@e2e-dev/core/lib/internal/globs';
import { isPlainObject } from '@e2e-dev/core/lib/internal/options';

export type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun';

export interface ProjectManager {
  readonly manager: PackageManager;
  readonly root: string;
  readonly yarnBerry: boolean;
}

const PACKAGE_MANAGERS: ReadonlySet<string> = new Set<PackageManager>(['npm', 'pnpm', 'yarn', 'bun']);
const LOCKFILES = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['package-lock.json', 'npm'],
] as const;

function isPackageManager(value: string | undefined): value is PackageManager {
  return value !== undefined && PACKAGE_MANAGERS.has(value);
}

function fieldManager(packageManagerField: string | undefined): PackageManager | undefined {
  const configured = packageManagerField?.split('@')[0];
  return isPackageManager(configured) ? configured : undefined;
}

function lockfileManager(dir: string): PackageManager | undefined {
  return LOCKFILES.find(([lock]) => {
    try {
      return statSync(path.join(dir, lock)).isFile();
    } catch {
      return false;
    }
  })?.[1];
}

export function detectPackageManager(
  dir: string,
  packageManagerField?: string,
  env: NodeJS.ProcessEnv = process.env,
): PackageManager {
  return fieldManager(packageManagerField) ?? lockfileManager(dir) ?? pinnedManager(dir)?.name ?? invokingManager(env);
}

export function detectWorkspacePackageManager(
  dir: string,
  env: NodeJS.ProcessEnv = process.env,
): ProjectManager {
  const project = path.resolve(dir);
  const own = managerAt(project) ?? workspaceGlobs(project)?.manager;
  if (own !== undefined) return projectManager(own, project, env);
  for (let current = path.dirname(project); ; current = path.dirname(current)) {
    const workspace = workspaceGlobs(current);
    if (workspace !== undefined) {
      const member = includesPackage(workspace.globs, path.relative(current, project).split(path.sep).join('/'));
      if (member) {
        return projectManager(managerAt(current) ?? workspace.manager ?? pinnedManager(current)?.name ?? pinnedManager(project)?.name ?? invokingManager(env), current, env);
      }
      break;
    }
    if (path.dirname(current) === current) break;
  }
  return projectManager(pinnedManager(project)?.name ?? invokingManager(env), project, env);
}

export function projectManager(manager: PackageManager, root: string, env: NodeJS.ProcessEnv = process.env): ProjectManager {
  return { manager, root, yarnBerry: manager === 'yarn' && usesYarnBerry(root, env) };
}

export const LOCKFILE_NAMES: readonly string[] = [...new Set(LOCKFILES.map(([lock]) => lock))];

function invokingManager(env: NodeJS.ProcessEnv): PackageManager {
  const invoking = env['npm_config_user_agent']?.split('/')[0];
  return isPackageManager(invoking) ? invoking : 'npm';
}

function managerAt(dir: string): PackageManager | undefined {
  const field = readPackageManifest(dir)?.['packageManager'];
  return fieldManager(typeof field === 'string' ? field : undefined) ?? lockfileManager(dir);
}

function pinnedManager(dir: string): { readonly name: PackageManager; readonly version: string | undefined } | undefined {
  const devEngines = readPackageManifest(dir)?.['devEngines'];
  const declared: unknown = isPlainObject(devEngines) ? devEngines['packageManager'] : undefined;
  const pin: unknown = Array.isArray(declared) && declared.length === 1 ? declared[0] : declared;
  if (!isPlainObject(pin)) return undefined;
  const { name, version } = pin;
  if (typeof name !== 'string' || !isPackageManager(name)) return undefined;
  return { name, version: typeof version === 'string' ? version : undefined };
}

function usesYarnBerry(root: string, env: NodeJS.ProcessEnv): boolean {
  if (existsSync(path.join(root, '.yarnrc.yml'))) return true;
  const field = readPackageManifest(root)?.['packageManager'];
  const major =
    (typeof field === 'string' ? /^yarn@(\d+)/u.exec(field)?.[1] : undefined) ??
    lockfileYarnMajor(root) ??
    pinnedYarnMajor(root) ??
    /^yarn\/(\d+)/u.exec(env['npm_config_user_agent'] ?? '')?.[1];
  return major !== undefined && Number(major) >= 2;
}

function lockfileYarnMajor(root: string): string | undefined {
  let lock: string;
  try {
    lock = readFileSync(path.join(root, 'yarn.lock'), 'utf8');
  } catch {
    return undefined;
  }
  if (/^__metadata:/mu.test(lock)) return '2';
  return /^# yarn lockfile v1$/mu.test(lock) ? '1' : undefined;
}

function pinnedYarnMajor(root: string): string | undefined {
  const pin = pinnedManager(root);
  return pin?.name === 'yarn' ? /^[\^~=v]?(\d+)(?:\.[\dx*]+)*$/u.exec(pin.version?.trim() ?? '')?.[1] : undefined;
}

export function readPackageManifest(dir: string): Record<string, unknown> | undefined {
  try {
    const manifest: unknown = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
    return isPlainObject(manifest) ? manifest : undefined;
  } catch {
    return undefined;
  }
}

function workspaceGlobs(dir: string): { globs: string[]; manager: PackageManager | undefined } | undefined {
  try {
    return { globs: pnpmWorkspacePackages(readFileSync(path.join(dir, 'pnpm-workspace.yaml'), 'utf8')), manager: 'pnpm' };
  } catch {
  }
  const field = readPackageManifest(dir)?.['workspaces'];
  const list = isPlainObject(field) && 'packages' in field ? field.packages : field;
  if (!Array.isArray(list)) return undefined;
  return { globs: list.filter((glob): glob is string => typeof glob === 'string'), manager: undefined };
}

function pnpmWorkspacePackages(text: string): string[] {
  const unquote = (value: string): string => value.trim().replace(/^(['"])(.*)\1$/u, '$2');
  const flow = /^packages:[ \t]*\[([^\]]*)\]/mu.exec(text.replace(/[ \t]+#.*$/gmu, ''));
  if (flow !== null) return flow[1]!.split(',').map(unquote).filter((glob) => glob !== '');
  const globs: string[] = [];
  let inside = false;
  for (const line of text.split(/\r?\n/u)) {
    if (/^packages:\s*(?:#.*)?$/u.test(line)) {
      inside = true;
      continue;
    }
    if (!inside || /^\s*(?:#.*)?$/u.test(line)) continue;
    const item = /^\s*-\s+(.+?)\s*(?:#.*)?$/u.exec(line);
    if (item === null) break;
    globs.push(unquote(item[1]!));
  }
  return globs;
}

function includesPackage(globs: readonly string[], relative: string): boolean {
  if (relative === '' || relative.startsWith('..')) return false;
  const matches = (pattern: string): boolean => {
    const normalized = pattern.replace(/^\.\//u, '').replace(/\/+$/u, '');
    if (normalized === relative) return true;
    try {
      return matchesGlob(compileGlob(normalized), relative);
    } catch {
      return false;
    }
  };
  return (
    globs.some((glob) => !glob.startsWith('!') && matches(glob)) &&
    !globs.some((glob) => glob.startsWith('!') && matches(glob.slice(1)))
  );
}

export function installCommand(manager: PackageManager): { args: string[]; env: NodeJS.ProcessEnv } {
  return {
    args: manager === 'pnpm' ? ['install', '--no-frozen-lockfile'] : ['install'],
    env: { YARN_ENABLE_IMMUTABLE_INSTALLS: 'false' },
  };
}

export function runScriptCommand(manager: PackageManager, name: string): string {
  switch (manager) {
    case 'npm':
      return `npm run ${name}`;
    case 'pnpm':
      return `pnpm ${name}`;
    case 'yarn':
      return `yarn ${name}`;
    case 'bun':
      return `bun run ${name}`;
  }
}

export function execCommand(manager: PackageManager, command: string): string {
  switch (manager) {
    case 'npm':
      return `npm exec -- ${command}`;
    case 'pnpm':
      return `pnpm exec ${command}`;
    case 'yarn':
      return `yarn exec -- ${command}`;
    case 'bun':
      return `bunx ${command}`;
  }
}

export function execArgv({ manager, yarnBerry }: Pick<ProjectManager, 'manager' | 'yarnBerry'>): { readonly command: string; readonly args: readonly string[] } {
  switch (manager) {
    case 'npm':
      return { command: 'npx', args: [] };
    case 'pnpm':
      return { command: 'pnpm', args: ['exec'] };
    case 'yarn':
      return { command: 'yarn', args: yarnBerry ? ['exec'] : ['--silent', 'exec', '--'] };
    case 'bun':
      return { command: 'bunx', args: [] };
  }
}

export function addDevDependencyCommand(manager: PackageManager, name: string): string {
  switch (manager) {
    case 'npm':
      return `npm install --save-dev ${name}`;
    case 'pnpm':
      return `pnpm add -D ${name}`;
    case 'yarn':
      return `yarn add -D ${name}`;
    case 'bun':
      return `bun add -d ${name}`;
  }
}
