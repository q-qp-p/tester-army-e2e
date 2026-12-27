import { isCiMode } from '@e2e-dev/core/lib/config/ci';
import { envValue } from '@e2e-dev/core/lib/internal/env';
import { sha256Hex } from '@e2e-dev/core/lib/internal/ids';
import { COMMIT_HASH, git } from '../internal/git.ts';

export type ProjectIdSource = 'root-commit' | 'git-remote' | 'ci-env';

export interface ProjectIdentity {
  readonly id: string;
  readonly source: ProjectIdSource;
}

const REMOTE_PROTOCOLS: ReadonlySet<string> = new Set(['https:', 'http:', 'ssh:', 'git:']);
const DEFAULT_PORTS: ReadonlyMap<string, string> = new Map([
  ['https:', '443'],
  ['http:', '80'],
  ['ssh:', '22'],
  ['git:', '9418'],
]);
const SCP_REMOTE = /^(?:[^@/\s:]+@)?([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?):(\/?[^/\s\\][^\s\\]*)$/iu;
const VERCEL_HOSTS: ReadonlyMap<string, string> = new Map([
  ['github', 'github.com'],
  ['gitlab', 'gitlab.com'],
  ['bitbucket', 'bitbucket.org'],
]);

const CI_REMOTE_URL_VARS = [
  'CI_REPOSITORY_URL',
  'CIRCLE_REPOSITORY_URL',
  'BUILDKITE_REPO',
  'BUILD_REPOSITORY_URI',
  'DRONE_GIT_HTTP_URL',
  'DRONE_REMOTE_URL',
  'CI_REPO_CLONE_URL',
  'CODEBUILD_SOURCE_REPO_URL',
  'SEMAPHORE_GIT_URL',
] as const;

const GENERIC_CI_REMOTE_URL_VARS = ['REPOSITORY_URL', 'GIT_URL'] as const;

function isLoopbackHost(hostname: string): boolean {
  if (hostname === 'localhost' || hostname === '::1' || hostname === '[::1]') return true;
  return hostname.startsWith('127.');
}

function cleanRemotePath(rawPath: string): string | undefined {
  const withoutQuery = rawPath.split(/[?#]/u, 1)[0] ?? '';
  if (withoutQuery.includes('\\') || /\s/u.test(withoutQuery)) return undefined;
  const segments = withoutQuery.split('/').filter((segment) => segment !== '');
  if (segments.length === 0 || segments.some((segment) => segment === '.' || segment === '..')) return undefined;
  const joined = segments.join('/').replace(/\.git$/iu, '').toLowerCase();
  return joined === '' ? undefined : joined;
}

function parseUrlRemote(value: string): string | undefined {
  const normalized = value.replace(/^git\+(https?|ssh):/iu, '$1:');
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    return undefined;
  }
  if (!REMOTE_PROTOCOLS.has(parsed.protocol)) return undefined;
  const hostname = parsed.hostname.toLowerCase();
  if (hostname === '' || isLoopbackHost(hostname)) return undefined;
  const path = cleanRemotePath(parsed.pathname);
  if (path === undefined) return undefined;
  const defaultPort = DEFAULT_PORTS.get(parsed.protocol);
  const port = parsed.port !== '' && parsed.port !== defaultPort ? `:${parsed.port}` : '';
  return `${hostname}${port}/${path}`;
}

function parseScpRemote(value: string): string | undefined {
  const match = SCP_REMOTE.exec(value);
  if (match === null) return undefined;
  const hostname = match[1]!.toLowerCase();
  if (hostname.length < 2 || isLoopbackHost(hostname)) return undefined;
  const path = cleanRemotePath(match[2]!);
  return path === undefined ? undefined : `${hostname}/${path}`;
}

function canonicalRemote(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === '') return undefined;
  if (trimmed.includes('://')) return parseUrlRemote(trimmed);
  return parseScpRemote(trimmed);
}

function canonicalSlug(base: string | undefined, fallbackHost: string, slug: string | undefined): string | undefined {
  const cleanedSlug = slug === undefined ? undefined : cleanRemotePath(slug);
  if (cleanedSlug === undefined || !cleanedSlug.includes('/')) return undefined;
  const rawBase = base?.trim();
  if (rawBase !== undefined && rawBase !== '') {
    const withScheme = rawBase.includes('://') ? rawBase : `https://${rawBase}`;
    return canonicalRemote(`${withScheme.replace(/\/+$/u, '')}/${cleanedSlug}`);
  }
  return canonicalRemote(`https://${fallbackHost}/${cleanedSlug}`);
}

function ciRemote(env: NodeJS.ProcessEnv): string | undefined {
  const slugSources: readonly (readonly [base: string | undefined, fallbackHost: string, slug: string | undefined])[] = [
    [envValue(env, 'GITHUB_SERVER_URL'), 'github.com', envValue(env, 'GITHUB_REPOSITORY')],
    [envValue(env, 'CI_SERVER_URL') ?? envValue(env, 'CI_SERVER_HOST'), 'gitlab.com', envValue(env, 'CI_PROJECT_PATH')],
    [undefined, 'bitbucket.org', envValue(env, 'BITBUCKET_REPO_FULL_NAME')],
    [undefined, 'github.com', envValue(env, 'TRAVIS_REPO_SLUG')],
  ];
  for (const [base, fallbackHost, slug] of slugSources) {
    const canonical = canonicalSlug(base, fallbackHost, slug);
    if (canonical !== undefined) return canonical;
  }
  const vercelOwner = envValue(env, 'VERCEL_GIT_REPO_OWNER');
  const vercelSlug = envValue(env, 'VERCEL_GIT_REPO_SLUG');
  const vercelHost = VERCEL_HOSTS.get(envValue(env, 'VERCEL_GIT_PROVIDER')?.toLowerCase() ?? '');
  if (vercelOwner !== undefined && vercelSlug !== undefined && vercelHost !== undefined) {
    const canonical = canonicalSlug(undefined, vercelHost, `${vercelOwner}/${vercelSlug}`);
    if (canonical !== undefined) return canonical;
  }
  for (const name of CI_REMOTE_URL_VARS) {
    const canonical = canonicalRemote(envValue(env, name));
    if (canonical !== undefined) return canonical;
  }
  if (isCiMode(env) || envValue(env, 'JENKINS_URL') !== undefined || envValue(env, 'NETLIFY') !== undefined) {
    for (const name of GENERIC_CI_REMOTE_URL_VARS) {
      const canonical = canonicalRemote(envValue(env, name));
      if (canonical !== undefined) return canonical;
    }
  }
  return undefined;
}

async function gitRemote(cwd: string): Promise<string | undefined> {
  const origin = await git(cwd, ['config', '--get', 'remote.origin.url']);
  const canonicalOrigin = canonicalRemote(origin);
  if (canonicalOrigin !== undefined) return canonicalOrigin;
  const listed = await git(cwd, ['remote']);
  if (listed === undefined || listed === '') return undefined;
  const remotes = listed
    .split('\n')
    .map((line) => line.trim())
    .filter((name) => name !== '' && name !== 'origin')
    .toSorted();
  for (const name of remotes) {
    const url = await git(cwd, ['config', '--get', `remote.${name}.url`]);
    const canonical = canonicalRemote(url);
    if (canonical !== undefined) return canonical;
  }
  return undefined;
}

async function gitInspection(cwd: string): Promise<{ readonly inGit: boolean; readonly rootCommit: string | undefined }> {
  const [shallow, roots] = await Promise.all([
    git(cwd, ['rev-parse', '--is-shallow-repository']),
    git(cwd, ['rev-list', '--max-parents=0', 'HEAD']),
  ]);
  if (shallow === undefined) return { inGit: false, rootCommit: undefined };
  if (shallow !== 'false' || roots === undefined) return { inGit: true, rootCommit: undefined };
  const commit = roots
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => COMMIT_HASH.test(line))
    .toSorted()[0];
  return { inGit: true, rootCommit: commit };
}

export function ciProjectId(env: NodeJS.ProcessEnv = process.env): ProjectIdentity | undefined {
  const ci = ciRemote(env);
  return ci === undefined ? undefined : { id: sha256Hex(`git-remote\n${ci}`), source: 'ci-env' };
}

export async function gitProjectId(projectRoot: string): Promise<ProjectIdentity | undefined> {
  const inspected = await gitInspection(projectRoot);
  if (inspected.rootCommit !== undefined) {
    return { id: sha256Hex(`git\n${inspected.rootCommit}`), source: 'root-commit' };
  }
  if (inspected.inGit) {
    const remote = await gitRemote(projectRoot);
    if (remote !== undefined) return { id: sha256Hex(`git-remote\n${remote}`), source: 'git-remote' };
  }
  return undefined;
}

export async function anonymousProjectId(
  projectRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ProjectIdentity | undefined> {
  return (await gitProjectId(projectRoot)) ?? ciProjectId(env);
}
