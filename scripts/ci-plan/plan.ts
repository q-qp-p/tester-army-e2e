export interface WorkspacePackage {
  readonly name: string;
  readonly dir: string;
  readonly runtime: readonly string[];
  readonly dev: readonly string[];
}

type Job = 'crates' | 'video' | 'native' | 'native-linux' | 'native-windows' | 'install';

export interface Plan {
  readonly suites: readonly string[];
  readonly packages: readonly string[] | 'all';
  readonly testbed: boolean;
  readonly testbedBrowsers: boolean;
  readonly bun: boolean;
  readonly install: boolean;
  readonly crates: boolean;
  readonly video: boolean;
  readonly native: boolean;
  readonly nativeLinux: boolean;
  readonly nativeWindows: boolean;
  readonly electron: boolean;
  readonly full?: string;
  readonly affected: readonly string[];
}

const RUNNER_SHARDS = 4;

const RUNNER_SUITES = Array.from({ length: RUNNER_SHARDS }, (_, index) => `runner ${index + 1}/${RUNNER_SHARDS}`);

const WEB_SHARDS = 2;

const WEB_SUITES = Array.from({ length: WEB_SHARDS }, (_, index) => `web ${index + 1}/${WEB_SHARDS}`);

export const RUNNER_UNIT = 'runner unit';

export const SUITES: readonly string[] = [...RUNNER_SUITES, ...WEB_SUITES, 'dom-conformance', 'desktop and mobile', 'packages'];

export const OWN_LEGS: readonly string[] = ['e2e', '@e2e-dev/web', '@e2e-dev/desktop', '@e2e-dev/mobile'];

export const INSTALL_SMOKE: readonly string[] = [
  '@e2e-dev/core',
  '@e2e-dev/dom',
  'e2e',
  '@e2e-dev/electron',
  '@e2e-dev/otel',
  '@e2e-dev/web',
  '@e2e-dev/mobile',
  '@e2e-dev/desktop',
  '@e2e-dev/desktop-darwin-arm64',
  '@e2e-dev/desktop-darwin-x64',
  '@e2e-dev/desktop-win32-x64',
  '@e2e-dev/mobile-experimental',
  '@e2e-dev/mobile-experimental-darwin-arm64',
  '@e2e-dev/mobile-experimental-darwin-x64',
  '@e2e-dev/mobile-experimental-linux-x64-gnu',
  '@e2e-dev/mobile-experimental-win32-x64',
];

const BROWSER_TESTS: readonly string[] = ['@e2e-dev/acp', '@e2e-dev/decision'];

export function packagesNeedBrowser(packages: Plan['packages']): boolean {
  return packages === 'all' || packages.some((name) => BROWSER_TESTS.includes(name));
}

const SOURCE_READS: Readonly<Record<string, readonly string[]>> = {
  e2e: ['@e2e-dev/mobile'],
  '@e2e-dev/acp': ['@e2e-dev/web'],
  '@e2e-dev/dom-conformance': ['@e2e-dev/web', '@e2e-dev/electron'],
};

const RUNNER_UNIT_READS: readonly string[] = ['@e2e-dev/github', '@e2e-dev/acp', '@e2e-dev/limrun', '@e2e-dev/argent-cloud'];

interface Rule {
  readonly paths: readonly string[];
  readonly full?: true;
  readonly tests?: readonly string[];
  readonly runnerUnit?: true;
  readonly jobs?: readonly Job[];
  readonly owner?: true;
}

const RULES: readonly Rule[] = [
  {
    paths: ['.github/workflows/spec.yml', '.github/actions/**', '.github/scripts/agent-device.cjs', 'scripts/stamp-dist.ts', 'scripts/compact-in-page.ts', 'scripts/ci-plan/**'],
    full: true,
  },
  { paths: ['packages/e2e/src/expect/video-media.ts', 'packages/e2e/tests/unit/video-encoding.test.ts'], owner: true, jobs: ['video'] },
  { paths: ['crates/**', 'Cargo.toml', 'Cargo.lock', 'rust-toolchain.toml', 'rustfmt.toml'], jobs: ['crates', 'native', 'native-linux', 'native-windows'] },
  { paths: ['scripts/native/**'], jobs: ['native', 'native-linux', 'native-windows'] },
  { paths: ['scripts/install-smoke.ts', 'scripts/public-packages.ts'], jobs: ['install'] },
  { paths: ['scripts/**'] },
  { paths: ['skills/e2e/**', 'README.md'], tests: ['e2e'] },
  { paths: ['docs/snippets/**'], tests: ['@e2e-dev/core'] },
  { paths: ['docs/examples/**'], tests: ['@e2e-dev/mobile'] },
  { paths: ['docs/**'] },
  { paths: ['skills/**', 'examples/**'], runnerUnit: true },
  { paths: ['packages/mobile-experimental/package.json'], owner: true, runnerUnit: true, jobs: ['native', 'native-linux', 'native-windows'] },
  {
    paths: ['packages/mobile-experimental/src/addon.ts', 'packages/mobile-experimental/src/native.ts', 'packages/mobile-experimental/npm/**'],
    owner: true,
    jobs: ['native', 'native-linux', 'native-windows'],
  },
  { paths: ['packages/*/package.json'], owner: true, runnerUnit: true },
  { paths: ['packages/**', 'apps/**'], owner: true },
  {
    paths: [
      '.dev/**',
      '.agents/**',
      '.claude/**',
      '.claude-plugin/**',
      '.cursor-plugin/**',
      'plugins/**',
      '.changeset/**',
      '.github/ISSUE_TEMPLATE/**',
      '.github/assets/**',
      '.github/PULL_REQUEST_TEMPLATE.md',
      '.github/CODEOWNERS',
      '.github/team.txt',
      '.github/filters.yml',
      '.github/actionlint.yaml',
      '.github/dependabot.yml',
      '.github/scripts/**',
      '.github/workflows/**',
      'AGENTS.md',
      'CLAUDE.md',
      'CONTRIBUTING.md',
      'CODE_OF_CONDUCT.md',
      'SECURITY.md',
      'LICENSE*',
      'NOTICE',
      '.oxlintrc.json',
      '.fallowrc.json',
      '.coderabbit.yaml',
      'cubic.yaml',
      'glama.json',
      'context7.json',
      'skills-lock.json',
      'skills.sh.json',
    ],
  },
];

function globPattern(glob: string): RegExp {
  const escape = (text: string): string => text.replace(/[.+?^${}()|[\]\\]/gu, '\\$&');
  return new RegExp(`^${glob.split('**').map((part) => part.split('*').map(escape).join('[^/]*')).join('.*')}$`, 'u');
}

const PATTERNS = new Map(RULES.flatMap((rule) => rule.paths.map((glob) => [glob, globPattern(glob)] as const)));

export function ruleFor(file: string): Rule | undefined {
  return RULES.find((rule) => rule.paths.some((glob) => PATTERNS.get(glob)!.test(file)));
}

const ALL_JOBS = { testbed: true, testbedBrowsers: true, bun: true, install: true, crates: true, video: true, native: true, nativeLinux: true, nativeWindows: true, electron: true } as const;

function fullPlan(why: string, workspace: readonly WorkspacePackage[]): Plan {
  return { suites: SUITES, packages: 'all', ...ALL_JOBS, full: why, affected: workspace.map((pkg) => pkg.name).toSorted() };
}

function ownerOf(file: string, workspace: readonly WorkspacePackage[]): WorkspacePackage | undefined {
  let owner: WorkspacePackage | undefined;
  for (const pkg of workspace) {
    if (file.startsWith(`${pkg.dir}/`) && (owner === undefined || pkg.dir.length > owner.dir.length)) owner = pkg;
  }
  return owner;
}

function runtimeClosure(changed: ReadonlySet<string>, workspace: readonly WorkspacePackage[]): Set<string> {
  const closure = new Set(changed);
  for (let grew = true; grew; ) {
    grew = false;
    for (const pkg of workspace) {
      if (!closure.has(pkg.name) && pkg.runtime.some((name) => closure.has(name))) {
        closure.add(pkg.name);
        grew = true;
      }
    }
  }
  return closure;
}

function runtimeInputs(name: string, workspace: readonly WorkspacePackage[], skip: string): Set<string> {
  const byName = new Map(workspace.map((pkg) => [pkg.name, pkg]));
  const inputs = new Set<string>();
  const visit = (current: string): void => {
    if (current === skip || inputs.has(current)) return;
    inputs.add(current);
    for (const next of byName.get(current)?.runtime ?? []) visit(next);
  };
  visit(name);
  return inputs;
}

export function planPullRequest(files: readonly string[], workspace: readonly WorkspacePackage[]): Plan {
  const names = new Set(workspace.map((pkg) => pkg.name));
  for (const name of [...OWN_LEGS, ...INSTALL_SMOKE, ...Object.keys(SOURCE_READS), ...Object.values(SOURCE_READS).flat(), ...RUNNER_UNIT_READS, ...BROWSER_TESTS, ...RULES.flatMap((rule) => rule.tests ?? [])]) {
    if (!names.has(name)) throw new Error(`scripts/ci-plan/plan.ts names ${name}, which is no workspace package`);
  }

  const changed = new Set<string>();
  const testsOnly = new Set<string>();
  const jobs = new Set<Job>();
  let runnerUnit = false;
  for (const file of files) {
    const rule = ruleFor(file);
    if (rule === undefined) return fullPlan(`${file} is in no area the plan knows`, workspace);
    if (rule.full) return fullPlan(`${file} changes what every job runs on`, workspace);
    if (rule.owner) {
      const owner = ownerOf(file, workspace);
      if (owner === undefined) return fullPlan(`${file} is in no workspace package`, workspace);
      changed.add(owner.name);
    }
    for (const name of rule.tests ?? []) testsOnly.add(name);
    if (rule.runnerUnit) runnerUnit = true;
    for (const job of rule.jobs ?? []) jobs.add(job);
  }

  const reached = runtimeClosure(changed, workspace);
  const affected = new Set([...reached, ...testsOnly]);
  for (const pkg of workspace) {
    if ([...pkg.dev, ...(SOURCE_READS[pkg.name] ?? [])].some((name) => reached.has(name))) affected.add(pkg.name);
  }

  const runner = affected.has('e2e');
  if (RUNNER_UNIT_READS.some((name) => reached.has(name))) runnerUnit = true;
  if (runnerUnit) affected.add('e2e');

  const legPackages = workspace.filter((pkg) => /^packages\/[^/]+$/u.test(pkg.dir) && !OWN_LEGS.includes(pkg.name)).map((pkg) => pkg.name);
  const tested = legPackages.filter((name) => affected.has(name)).toSorted();
  const packages = tested.length === legPackages.length ? 'all' : tested;

  const suites = SUITES.filter((suite) => {
    if (suite.startsWith('runner ')) return runner;
    if (suite.startsWith('web ')) return affected.has('@e2e-dev/web');
    if (suite === 'dom-conformance') return affected.has('@e2e-dev/dom-conformance');
    if (suite === 'desktop and mobile') return affected.has('@e2e-dev/desktop') || affected.has('@e2e-dev/mobile');
    return tested.length > 0;
  });
  if (runnerUnit && !runner) suites.unshift(RUNNER_UNIT);

  const desktopInputs = runtimeInputs('@e2e-dev/desktop', workspace, 'e2e');
  const native = jobs.has('native') || [...changed].some((name) => desktopInputs.has(name));

  return {
    suites,
    packages,
    testbed: affected.has('@e2e-dev/testbed'),
    testbedBrowsers: reached.has('@e2e-dev/web') || reached.has('e2e') || changed.has('@e2e-dev/testbed'),
    bun: reached.has('e2e'),
    install: jobs.has('install') || INSTALL_SMOKE.some((name) => reached.has(name)),
    crates: jobs.has('crates'),
    video: jobs.has('video'),
    native,
    nativeLinux: jobs.has('native-linux'),
    nativeWindows: native || jobs.has('native-windows') || affected.has('@e2e-dev/desktop-testbed'),
    electron: affected.has('@e2e-dev/electron') || affected.has('@e2e-dev/electron-testbed'),
    affected: [...affected].toSorted(),
  };
}

export function planEverything(why: string, workspace: readonly WorkspacePackage[]): Plan {
  return fullPlan(why, workspace);
}

export function planMergeQueue(plan: Plan): Plan {
  return {
    ...plan,
    testbedBrowsers: false,
    bun: false,
    install: false,
    crates: false,
    video: false,
    native: false,
    nativeLinux: false,
    nativeWindows: false,
    electron: false,
  };
}
