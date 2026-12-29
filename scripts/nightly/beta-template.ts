import { getReleasePlan } from '@changesets/get-release-plan';
import { REPO_ROOT, publicPackages } from '../public-packages.ts';

const REGISTRY = 'https://registry.npmjs.org';
const CONCURRENCY = 8;

export interface BetaRelease {
  readonly name: string;
  readonly newVersion: string;
}

export function nextBetaNumber(
  releases: readonly BetaRelease[],
  publishedVersions: ReadonlyMap<string, readonly string[]>,
): number {
  let highest = -1;
  for (const { name, newVersion } of releases) {
    const prefix = `${newVersion}-beta.`;
    for (const version of publishedVersions.get(name) ?? []) {
      if (!version.startsWith(prefix)) continue;
      const suffix = version.slice(prefix.length);
      if (!/^\d+$/.test(suffix)) continue;
      const index = Number(suffix);
      if (index > highest) highest = index;
    }
  }
  return highest + 1;
}

async function fetchPublishedVersions(name: string): Promise<string[]> {
  const url = `${REGISTRY}/${encodeURIComponent(name)}`;
  let lastStatus: number | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await fetch(url, {
      headers: { accept: 'application/vnd.npm.install-v1+json' },
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status === 404) {
      throw new Error(`${name} is not on npm yet; bootstrap a 0.0.0 placeholder and OIDC trusted publishing first`);
    }
    if (response.ok) {
      const packument = (await response.json()) as { versions?: Record<string, unknown> };
      return Object.keys(packument.versions ?? {});
    }
    lastStatus = response.status;
    if (attempt === 0 && (response.status === 429 || response.status >= 500)) {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      continue;
    }
    break;
  }
  throw new Error(`npm registry returned ${String(lastStatus)} for ${name}`);
}

async function fetchAllPublishedVersions(names: readonly string[]): Promise<Map<string, string[]>> {
  const versions = new Map<string, string[]>();
  for (let i = 0; i < names.length; i += CONCURRENCY) {
    const batch = names.slice(i, i + CONCURRENCY);
    const entries = await Promise.all(
      batch.map(async (name) => [name, await fetchPublishedVersions(name)] as const),
    );
    for (const [name, list] of entries) versions.set(name, list);
  }
  return versions;
}

if (import.meta.main) {
  const publicNames = new Set(publicPackages().map(({ manifest }) => manifest.name));
  const plan = await getReleasePlan(REPO_ROOT);
  const releases = plan.releases.flatMap(({ name, type, newVersion }) =>
    type !== 'none' && publicNames.has(name) && newVersion !== undefined ? [{ name, newVersion }] : [],
  );
  const planned = new Set(releases.map(({ name }) => name));
  const missing = [...publicNames].filter((name) => !planned.has(name)).toSorted();
  if (missing.length > 0) {
    process.stderr.write(
      `missing public packages from release plan (${missing.join(', ')}); run node scripts/canary-changeset.ts first\n`,
    );
    process.exit(1);
  }
  const published = await fetchAllPublishedVersions(releases.map(({ name }) => name));
  const next = nextBetaNumber(releases, published);
  const runner = releases.find(({ name }) => name === 'e2e');
  const label = runner === undefined ? `beta.${next}` : `e2e@${runner.newVersion}-beta.${next}`;
  process.stderr.write(`next beta template: {tag}.${next} (${label} across ${releases.length} packages)\n`);
  process.stdout.write(`{tag}.${next}\n`);
}
