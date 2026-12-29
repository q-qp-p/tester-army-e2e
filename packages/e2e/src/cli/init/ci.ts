import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { isAlias, isMap, isNode, isScalar, isSeq, parseAllDocuments, parseDocument, visit, type Document, type Scalar, type YAMLMap, type YAMLSeq } from 'yaml';
import { TARGET_KEYS } from '../../config/targets.ts';
import { isRecord } from '@e2e-dev/core/lib/internal/objects';
import { targetName } from '@e2e-dev/core/lib/config/targets';
import { isEngine } from '@e2e-dev/core/lib/engine/results';
import { isLoopbackHost } from '@e2e-dev/core/lib/internal/urls';
import { runScriptCommand, type PackageManager } from '../../internal/package-manager.ts';
import type { E2EConfig } from '../../run-types.ts';
import { DOCS_URL } from '../docs-url.ts';
import type { CiId } from './choices.ts';
import { GATEWAYS, type GatewayPreset } from './gateways.ts';
import { OBSERVABILITY, type ObservabilityPreset } from './observability.ts';

export interface CiFile {
  readonly file: string;
  readonly existing: boolean;
  readonly include?: string;
  readonly note?: string;
  readonly jobSuffix?: string;
}

export interface CiService {
  readonly id: CiId;
  readonly label: string;
  readonly hint: string;
  readonly docs: string;
  locate(repositoryRoot: string): CiFile;
  render(context: WorkflowContext): string;
  secretHint(name: string): string;
}

const GITHUB_WORKFLOW = '.github/workflows/e2e.yml';
export const GITLAB_PIPELINE = '.gitlab-ci.yml';
const GITLAB_INCLUDED = '.gitlab/e2e.gitlab-ci.yml';

export const CI_SERVICES: readonly CiService[] = [
  {
    id: 'github-actions',
    label: 'GitHub Actions',
    hint: 'on every pull request and push to main',
    docs: '/ci/github-actions',
    locate: locateGithubWorkflow,
    render: (context) => renderGithubWorkflow(context),
    secretHint: (name) => `The workflow reads ${name} from the repository secrets; add it with gh secret set ${name}`,
  },
  {
    id: 'gitlab',
    label: 'GitLab CI/CD',
    hint: 'in every merge request and on the default branch',
    docs: '/ci/gitlab',
    locate: locateGitlabPipeline,
    render: (context) => renderGitlabPipeline(context),
    secretHint: (name) =>
      `The pipeline reads ${name} from the project's CI/CD variables; add it masked and hidden with glab variable set ${name} --masked --hidden --raw`,
  },
];

export function getCiService(id: CiId): CiService {
  const service = CI_SERVICES.find((entry) => entry.id === id);
  if (service === undefined) throw new Error(`unknown CI service: ${id}`);
  return service;
}

const COMMAND_KEYS = new Set(['run', 'script', 'before_script', 'after_script']);

const E2E_RUN = /(?:^|[\s;&|()'"`])e2e\s+run(?=$|[\s;&|()'"`])/u;

function runsE2E(pipeline: string): boolean {
  let runs = false;
  visit(parseDocument(pipeline), {
    Pair(_key, pair) {
      if (!isScalar(pair.key) || !COMMAND_KEYS.has(String(pair.key.value)) || !isNode(pair.value)) return undefined;
      visit(pair.value, {
        Scalar(_index, command) {
          runs ||= String(command.value).split('\n').some((line) => E2E_RUN.test(line.replace(/(?:^|\s)#.*$/u, '')));
        },
      });
      return runs ? visit.BREAK : visit.SKIP;
    },
  });
  return runs;
}

function locateGithubWorkflow(root: string): CiFile {
  const workflows = path.join(root, '.github', 'workflows');
  const running = existsSync(workflows)
    ? readdirSync(workflows).filter((name) => /\.ya?ml$/u.test(name)).find((name) => runsE2E(readFileSync(path.join(workflows, name), 'utf8')))
    : undefined;
  if (running !== undefined) return { file: `.github/workflows/${running}`, existing: true };
  return { file: GITHUB_WORKFLOW, existing: existsSync(path.join(root, GITHUB_WORKFLOW)) };
}

function locateGitlabPipeline(root: string): CiFile {
  const main = path.join(root, GITLAB_PIPELINE);
  if (!existsSync(main)) return { file: GITLAB_PIPELINE, existing: false };
  const pipeline = readFileSync(main, 'utf8');
  if (runsE2E(pipeline)) return { file: GITLAB_PIPELINE, existing: true };
  const stages = gitlabStages(pipeline);
  const taken = GITLAB_JOBS.some((name) => new RegExp(`^${name.replaceAll('.', '\\.')}\\s*:`, 'mu').test(pipeline));
  return {
    file: GITLAB_INCLUDED,
    existing: existsSync(path.join(root, GITLAB_INCLUDED)),
    include: `include:\n  - local: ${GITLAB_INCLUDED}`,
    ...(stages !== undefined && !stages.includes('test')
      ? { note: `The e2e jobs run in the test stage; add test to the stages in ${GITLAB_PIPELINE}` }
      : {}),
    ...(taken ? { jobSuffix: '-run' } : {}),
  };
}

const GITLAB_JOBS = ['e2e-web', '.e2e-mobile', 'e2e-ios', 'e2e-android'] as const;

function gitlabStages(pipeline: string): string[] | undefined {
  const stages = parseAllDocuments(pipeline)
    .map((document) => {
      const node = document.get('stages', true);
      return isAlias(node) ? node.resolve(document) : node;
    })
    .find(isSeq);
  return stages?.items.map((item) => String(isScalar(item) ? item.value : item));
}

const DEFAULT_NODE = '24';

const LOCKFILE: Record<PackageManager, string> = {
  npm: 'package-lock.json',
  pnpm: 'pnpm-lock.yaml',
  yarn: 'yarn.lock',
  bun: 'bun.lock',
};

export interface WorkflowContext {
  readonly manager: PackageManager;
  readonly projectDir: string;
  readonly installDir: string;
  readonly nodeVersionFile?: string;
  readonly nodeMajor?: string;
  readonly pnpmVersion?: string;
  readonly yarnBerry?: boolean;
  readonly lockfile?: string;
  readonly secrets: readonly string[];
  readonly jobs: CiJobs;
  readonly webBuild?: string;
  readonly jobSuffix?: string;
}

export interface CiJobs {
  readonly web?: readonly string[] | 'all';
  readonly ios?: { readonly targets: readonly string[]; readonly build: IosBuild };
  readonly android?: { readonly targets: readonly string[]; readonly build: AndroidBuild };
}

export type IosBuild =
  | { readonly kind: 'expo' }
  | { readonly kind: 'react-native'; readonly workspace: string; readonly bundler: boolean }
  | { readonly kind: 'custom' };

export type AndroidBuild =
  | { readonly kind: 'expo'; readonly prebuild: boolean }
  | { readonly kind: 'react-native' }
  | { readonly kind: 'custom' };

export interface CiTarget {
  readonly name: string;
  readonly platform: string;
}

const PHONES = new Set(['ios', 'android']);

const NO_JOB: ReadonlyMap<string, { readonly needs: string; readonly docs: string }> = new Map([
  ['electron', { needs: 'an Electron app needs a display, so run it under xvfb-run on Linux', docs: '/electron#run-in-ci-on-linux' }],
  ['macos', { needs: 'a macOS app needs a Mac runner whose CI agent has the Accessibility permission', docs: '/desktop#set-up' }],
]);

export function hasJob(platform: string): boolean {
  return !NO_JOB.has(platform);
}

export function withoutJobNotices(targets: readonly CiTarget[]): readonly string[] {
  return [...NO_JOB].flatMap(([platform, { needs, docs }]) => {
    const names = targets.filter((target) => target.platform === platform).map((target) => target.name);
    return names.length === 0 ? [] : [`No CI job runs ${names.join(', ')}: ${needs}; see ${DOCS_URL}${docs}`];
  });
}

export function ciJobs(targets: readonly CiTarget[], builds: { ios: IosBuild; android: AndroidBuild }): CiJobs {
  const named = (platform: string) => targets.filter((target) => target.platform === platform).map((target) => target.name);
  const others = targets.filter((target) => !PHONES.has(target.platform) && hasJob(target.platform)).map((target) => target.name);
  return {
    ...(others.length === 0 ? {} : { web: others.length < targets.length ? others : 'all' }),
    ...(named('ios').length === 0 ? {} : { ios: { targets: named('ios'), build: builds.ios } }),
    ...(named('android').length === 0 ? {} : { android: { targets: named('android'), build: builds.android } }),
  };
}

export function configTargets(config: E2EConfig): CiTarget[] {
  return (Array.isArray(config.targets) ? config.targets : []).flatMap((target: unknown) => {
    if (!isRecord(target) || Object.keys(target).some((key) => !TARGET_KEYS.has(key))) return [];
    const { engine } = target;
    if (!isEngine(engine)) return [];
    const name = targetName(target, engine.platform);
    return typeof name === 'string' ? [{ name, platform: engine.platform }] : [];
  });
}

const APK = 'android/app/build/outputs/apk/release/app-release.apk';

export function detectMobileBuilds(projectDir: string, dependsOn: (name: string) => boolean): { ios: IosBuild; android: AndroidBuild } {
  const ios = path.join(projectDir, 'ios');
  const workspace = existsSync(ios) && statSync(ios).isDirectory()
    ? readdirSync(ios).find((name) => name.endsWith('.xcworkspace') && name !== 'Pods.xcworkspace')
    : undefined;
  const gradle = existsSync(path.join(projectDir, 'android', 'gradlew'));
  if (dependsOn('expo')) {
    return { ios: { kind: 'expo' }, android: { kind: 'expo', prebuild: !gradle } };
  }
  if (dependsOn('react-native')) {
    return {
      ios: workspace === undefined
        ? { kind: 'custom' }
        : { kind: 'react-native', workspace: workspace.replace(/\.xcworkspace$/u, ''), bundler: existsSync(path.join(projectDir, 'Gemfile')) },
      android: gradle ? { kind: 'react-native' } : { kind: 'custom' },
    };
  }
  return { ios: { kind: 'custom' }, android: { kind: 'custom' } };
}

function iosBuild(manager: PackageManager, build: IosBuild): { comment: string; lines: string[] } {
  switch (build.kind) {
    case 'expo':
      return {
        comment: ' Expo generates ios/ (CNG): expo run:ios prebuilds it, installs the pods, and builds without a simulator.',
        lines: [exec(manager, 'expo run:ios --configuration Release --device generic --no-bundler --output build/ios')],
      };
    case 'react-native':
      return {
        comment: ' Installs the pods, then builds the workspace for the simulator into build/.',
        lines: [
          ...(build.bundler ? ['bundle install', '(cd ios && bundle exec pod install)'] : ['(cd ios && pod install)']),
          `xcodebuild -workspace ios/${build.workspace}.xcworkspace -scheme ${build.workspace} -configuration Release -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' -derivedDataPath build`,
        ],
      };
    case 'custom':
      return {
        comment: ' Replace this step with your app\'s Release build for the iOS simulator, with the .app under build/.',
        lines: ['echo "Replace this step with your app\'s build for the simulator, with the .app under build/" >&2', 'exit 1'],
      };
  }
}

function androidBuild(manager: PackageManager, build: AndroidBuild): { comment: string; lines: string[] } {
  const gradle = '(cd android && ./gradlew :app:assembleRelease -PreactNativeArchitectures=x86_64)';
  switch (build.kind) {
    case 'expo':
      return {
        comment: ' Expo generates android/ (CNG) and signs release builds with the debug keystore.\n Only the emulator\'s ABI: building all four takes about 25 minutes longer.',
        lines: [...(build.prebuild ? [exec(manager, 'expo prebuild --platform android --no-install')] : []), gradle],
      };
    case 'react-native':
      return {
        comment: ' Only the emulator\'s ABI: building all four takes about 25 minutes longer.',
        lines: [gradle],
      };
    case 'custom':
      return {
        comment: ` Replace this step with your app's release build, an APK at ${APK}.`,
        lines: [`echo "Replace this step with your app's build, an APK at ${APK}" >&2`, 'exit 1'],
      };
  }
}

function exec(manager: PackageManager, command: string): string {
  switch (manager) {
    case 'npm':
      return `npx ${command}`;
    case 'pnpm':
      return `pnpm exec ${command}`;
    case 'yarn':
      return `yarn ${command}`;
    case 'bun':
      return `bunx ${command}`;
  }
}

function frozenInstall(manager: PackageManager, yarnBerry: boolean): string {
  switch (manager) {
    case 'npm':
      return 'npm ci';
    case 'pnpm':
      return 'pnpm install --frozen-lockfile';
    case 'yarn':
      return yarnBerry ? 'yarn install --immutable' : 'yarn install --frozen-lockfile';
    case 'bun':
      return 'bun install --frozen-lockfile';
  }
}

function join(dir: string, file: string): string {
  return dir === '' ? file : `${dir}/${file}`;
}

const STRINGIFY = { lineWidth: 0, flowCollectionPadding: false } as const;

function readTemplate(name: string): Document {
  return parseDocument(readFileSync(new URL(`../../../templates/ci/${name}`, import.meta.url), 'utf8'));
}

function templateCommand(manager: PackageManager, template: string, targets?: readonly string[] | 'all'): string {
  const bare = template.replace(/^npx /u, '');
  if (targets === undefined) return exec(manager, bare);
  return exec(manager, bare.replace(/ --target \S+/u, targets === 'all' ? '' : ` --target ${targets.join(',')}`));
}

function findItem(items: readonly unknown[], key: string, matches: (value: string) => boolean): YAMLMap {
  const found = items.find((item): item is YAMLMap => {
    if (!isMap(item)) return false;
    const value = item.get(key);
    return typeof value === 'string' && matches(value);
  });
  if (found === undefined) throw new Error(`the CI template has no step with ${key} ${matches.toString()}`);
  return found;
}

function setBefore(doc: Document, map: YAMLMap, key: string, value: unknown, before: string): void {
  map.delete(key);
  const at = map.items.findIndex((pair) => isScalar(pair.key) && pair.key.value === before);
  const pair = doc.createPair(key, value);
  if (at === -1) map.items.push(pair);
  else map.items.splice(at, 0, pair);
}

function setUpGithubJob(doc: Document, job: YAMLMap, context: WorkflowContext): void {
  const { manager, projectDir, installDir } = context;
  const lockfile = join(installDir, context.lockfile ?? LOCKFILE[manager]);
  const steps = job.get('steps') as YAMLSeq;
  if (projectDir !== '') setBefore(doc, job, 'defaults', { run: { 'working-directory': projectDir } }, 'steps');

  const setupNode = findItem(steps.items, 'uses', (uses) => uses.startsWith('actions/setup-node@'));
  const nodeOptions = setupNode.get('with') as YAMLMap;
  if (context.nodeVersionFile !== undefined) {
    nodeOptions.delete('node-version');
    setBefore(doc, nodeOptions, 'node-version-file', context.nodeVersionFile, 'cache');
  }
  if (manager === 'bun') nodeOptions.delete('cache');
  else nodeOptions.set('cache', manager);
  if (manager !== 'bun' && lockfile !== LOCKFILE[manager]) nodeOptions.set('cache-dependency-path', lockfile);

  const setup = (readTemplate('github-actions-setup.yml').get(manager) as YAMLSeq | undefined)?.items ?? [];
  if (manager === 'pnpm') {
    const setupPnpm = setup[0] as YAMLMap;
    if (context.pnpmVersion !== undefined) setupPnpm.set('with', doc.createNode({ version: context.pnpmVersion }));
    else if (installDir !== '') setupPnpm.set('with', doc.createNode({ package_json_file: join(installDir, 'package.json') }));
  }
  if (manager === 'bun' && installDir !== '') {
    (setup[0] as YAMLMap).set('with', doc.createNode({ 'bun-version-file': join(installDir, 'package.json') }));
  }
  steps.items.splice(steps.items.indexOf(setupNode), 0, ...setup);

  const install = findItem(steps.items, 'name', (name) => name === 'Install dependencies');
  install.set('run', frozenInstall(manager, context.yarnBerry === true));
  if (installDir !== projectDir) install.set('working-directory', installDir === '' ? '.' : installDir);

  for (const step of steps.items) {
    const options = isMap(step) ? step.get('with') : undefined;
    if (isMap(options) && typeof options.get('key') === 'string') {
      options.set('key', String(options.get('key')).replace(`hashFiles('${LOCKFILE.npm}')`, `hashFiles('${lockfile}')`));
    }
  }
}

function finishGithubJob(doc: Document, job: YAMLMap, context: WorkflowContext, run: YAMLMap, targets: readonly string[] | 'all'): void {
  const steps = (job.get('steps') as YAMLSeq).items;
  const script = run.getIn(['with', 'script'], true);
  if (isScalar(script)) {
    script.value = String(script.value).split('\n').map((line) => (line.startsWith('npx ') ? templateCommand(context.manager, line, targets) : line)).join('\n');
    if (context.projectDir !== '') (run.get('with') as YAMLMap).set('working-directory', context.projectDir);
  } else {
    run.set('run', templateCommand(context.manager, String(run.get('run')), targets));
  }
  const kept = (run.get('env') as YAMLMap | undefined)?.items.filter((pair) => isScalar(pair.key) && pair.key.value !== TEMPLATE_SECRET) ?? [];
  const env = doc.createNode(Object.fromEntries(context.secrets.map((name) => [name, `\${{ secrets.${name} }}`]))) as YAMLMap;
  env.items.push(...kept);
  if (env.items.length === 0) run.delete('env');
  else run.set('env', env);

  if (context.projectDir !== '') {
    const upload = findItem(steps, 'name', (name) => name === 'Upload the report').get('with') as YAMLMap;
    const paths = upload.get('path', true) as Scalar<string>;
    paths.value = paths.value.split('\n').map((line) => (line === '' ? line : join(context.projectDir, line))).join('\n');
  }
}

const TEMPLATE_SECRET = 'AI_GATEWAY_API_KEY';

function setGithubBuild(job: YAMLMap, build: { comment: string; lines: string[] }): void {
  const step = findItem((job.get('steps') as YAMLSeq).items, 'name', (name) => name === 'Build the app');
  step.commentBefore = build.comment;
  step.set('run', build.lines.join('\n') + (build.lines.length > 1 ? '\n' : ''));
}

export function renderGithubWorkflow(context: WorkflowContext): string {
  const doc = readTemplate('github-actions.yml');
  const jobs = doc.get('jobs') as YAMLMap;
  const byName = (job: YAMLMap, name: string): YAMLMap => findItem((job.get('steps') as YAMLSeq).items, 'name', (value) => value === name);

  for (const platform of ['web', 'ios', 'android'] as const) {
    if (context.jobs[platform] === undefined) jobs.delete(platform);
    else setUpGithubJob(doc, jobs.get(platform) as YAMLMap, context);
  }
  const firstJob = jobs.items[0]?.key;
  if (isScalar(firstJob)) firstJob.spaceBefore = false;
  if (context.jobs.web !== undefined) {
    const job = jobs.get('web') as YAMLMap;
    const browsers = byName(job, 'Install browsers');
    browsers.set('run', templateCommand(context.manager, String(browsers.get('run'))));
    const run = byName(job, 'Run e2e');
    if (context.webBuild !== undefined) {
      const steps = job.get('steps') as YAMLSeq;
      const build = doc.createNode({ name: 'Build the app', run: runScriptCommand(context.manager, context.webBuild) }) as YAMLMap;
      build.commentBefore = ' e2e.config.ts serves this build in CI.';
      build.spaceBefore = true;
      steps.items.splice(steps.items.indexOf(run), 0, build);
    }
    finishGithubJob(doc, job, context, run, context.jobs.web);
  }
  if (context.jobs.ios !== undefined) {
    const job = jobs.get('ios') as YAMLMap;
    setGithubBuild(job, iosBuild(context.manager, context.jobs.ios.build));
    finishGithubJob(doc, job, context, byName(job, 'Run e2e'), context.jobs.ios.targets);
  }
  if (context.jobs.android !== undefined) {
    const job = jobs.get('android') as YAMLMap;
    setGithubBuild(job, androidBuild(context.manager, context.jobs.android.build));
    finishGithubJob(doc, job, context, byName(job, 'Run e2e'), context.jobs.android.targets);
  }
  return doc.toString(STRINGIFY);
}

const GITLAB_STORE: Record<PackageManager, string | undefined> = {
  npm: '.npm',
  pnpm: '.pnpm-store',
  yarn: '.yarn-cache',
  bun: undefined,
};

const COREPACK = ['command -v corepack || npm install --global corepack', 'corepack enable'];

function gitlabInstall(context: WorkflowContext): string[] {
  const { manager } = context;
  switch (manager) {
    case 'npm':
      return ['npm ci --cache .npm --prefer-offline'];
    case 'pnpm':
      return [
        ...(context.pnpmVersion === undefined ? COREPACK : [`npm install --global pnpm@${context.pnpmVersion}`]),
        'pnpm config set store-dir .pnpm-store',
        'pnpm install --frozen-lockfile',
      ];
    case 'yarn':
      return context.yarnBerry === true
        ? [...COREPACK, 'yarn install --immutable']
        : ['command -v yarn || npm install --global yarn', 'yarn install --frozen-lockfile --cache-folder .yarn-cache'];
    case 'bun':
      return ['npm install --global bun', 'bun install --frozen-lockfile'];
  }
}

function gitlabCd(to: string, from = ''): string[] {
  if (from === to) return [];
  return [to === '' ? 'cd "$CI_PROJECT_DIR"' : `cd "$CI_PROJECT_DIR/${to}"`];
}

function gitlabMobileScript(doc: Document, job: YAMLMap, context: WorkflowContext, build: { comment: string; lines: string[] }, targets: readonly string[]): void {
  const { manager, projectDir, installDir } = context;
  const script = job.get('script') as YAMLSeq<Scalar<string>>;
  const lastBuildLine = script.items.findLastIndex((item) => /\bnpx expo |gradlew/u.test(item.value));
  const device = script.items.slice(lastBuildLine + 1);
  const lines = doc.createNode<string[]>([
    ...gitlabCd(installDir),
    frozenInstall(manager, context.yarnBerry === true),
    ...gitlabCd(projectDir, installDir),
    ...build.lines,
  ]);
  lines.items[lines.items.length - build.lines.length]!.commentBefore = build.comment;
  for (const item of device) {
    if (item.value.startsWith('npx ')) item.value = templateCommand(manager, item.value, targets);
  }
  lines.items.push(...device);
  job.set('script', lines);
}

export function renderGitlabPipeline(context: WorkflowContext): string {
  const { manager, projectDir, installDir } = context;
  const doc = readTemplate('gitlab-ci.yml');
  const root = doc.contents as YAMLMap;
  const prefixed = (seq: YAMLSeq<Scalar<string>>) => {
    for (const item of seq.items) item.value = join(projectDir, item.value);
  };

  if (context.jobs.web === undefined) {
    root.delete('e2e-web');
  } else {
    const job = root.get('e2e-web') as YAMLMap;
    const store = manager === 'yarn' && context.yarnBerry === true ? undefined : GITLAB_STORE[manager];
    const usesCorepack = (manager === 'pnpm' && context.pnpmVersion === undefined) || (manager === 'yarn' && context.yarnBerry === true);
    job.set('image', `node:${context.nodeMajor ?? DEFAULT_NODE}`);
    if (usesCorepack) (job.get('variables') as YAMLMap).set('COREPACK_ENABLE_DOWNLOAD_PROMPT', '0');
    (job.getIn(['cache', 'key', 'files']) as YAMLSeq).set(0, join(installDir, context.lockfile ?? LOCKFILE[manager]));
    const cachePaths = job.getIn(['cache', 'paths']) as YAMLSeq;
    if (store === undefined) cachePaths.delete(1);
    else cachePaths.set(1, `${join(installDir, store)}/`);
    const [, browsers, run] = (job.get('script') as YAMLSeq<Scalar<string>>).items;
    job.set('script', doc.createNode([
      ...gitlabCd(installDir),
      ...gitlabInstall(context),
      ...gitlabCd(projectDir, installDir),
      templateCommand(manager, browsers!.value),
      ...(context.webBuild === undefined ? [] : [runScriptCommand(manager, context.webBuild)]),
      templateCommand(manager, run!.value, context.jobs.web),
    ]));
    if (projectDir !== '') {
      prefixed(job.getIn(['artifacts', 'paths']) as YAMLSeq<Scalar<string>>);
      const junit = job.getIn(['artifacts', 'reports', 'junit'], true) as Scalar<string>;
      junit.value = join(projectDir, junit.value);
    }
  }

  if (context.jobs.ios === undefined) root.delete('e2e-ios');
  else gitlabMobileScript(doc, root.get('e2e-ios') as YAMLMap, context, iosBuild(manager, context.jobs.ios.build), context.jobs.ios.targets);
  if (context.jobs.android === undefined) root.delete('e2e-android');
  else gitlabMobileScript(doc, root.get('e2e-android') as YAMLMap, context, androidBuild(manager, context.jobs.android.build), context.jobs.android.targets);
  if (context.jobs.ios === undefined && context.jobs.android === undefined) {
    root.delete('.e2e-mobile');
  } else if (projectDir !== '') {
    const mobile = root.get('.e2e-mobile') as YAMLMap;
    prefixed(mobile.getIn(['artifacts', 'paths']) as YAMLSeq<Scalar<string>>);
    const junit = mobile.getIn(['artifacts', 'reports', 'junit'], true) as Scalar<string>;
    junit.value = join(projectDir, junit.value);
  }

  const firstJob = root.items[0]?.key;
  if (isScalar(firstJob)) firstJob.spaceBefore = false;
  if (context.jobSuffix !== undefined) {
    for (const pair of root.items) {
      if (isScalar(pair.key)) pair.key.value = `${String(pair.key.value)}${context.jobSuffix}`;
      const extended = isMap(pair.value) ? pair.value.get('extends', true) : undefined;
      if (isScalar(extended)) extended.value = `${String(extended.value)}${context.jobSuffix}`;
    }
  }
  return doc.toString(STRINGIFY);
}

export function findRepositoryRoot(dir: string, fallback: string): string {
  for (let current = path.resolve(dir); ; current = path.dirname(current)) {
    if (existsSync(path.join(current, '.git'))) return current;
    if (path.dirname(current) === current) return path.resolve(fallback);
  }
}

export function detectCiService(repositoryRoot: string): CiId | undefined {
  let remotes = '';
  const gitConfig = path.join(repositoryRoot, '.git', 'config');
  try {
    if (statSync(gitConfig).isFile()) remotes = readFileSync(gitConfig, 'utf8');
  } catch {
  }
  if (existsSync(path.join(repositoryRoot, GITLAB_PIPELINE)) || /url\s*=.*\bgitlab\./u.test(remotes)) return 'gitlab';
  if (existsSync(path.join(repositoryRoot, '.github')) || /url\s*=.*github\.com[:/]/u.test(remotes)) return 'github-actions';
  return undefined;
}

export function findNodeVersionFile(projectDir: string, repositoryRoot: string): string | undefined {
  const root = path.resolve(repositoryRoot);
  for (let current = path.resolve(projectDir); ; current = path.dirname(current)) {
    for (const name of ['.nvmrc', '.node-version']) {
      if (existsSync(path.join(current, name))) return path.join(current, name);
    }
    if (current === root || path.dirname(current) === current) return undefined;
  }
}

export function readNodeMajor(file: string): string | undefined {
  try {
    return /^v?(\d+)(?:\.|\s|$)/u.exec(readFileSync(file, 'utf8').trim())?.[1];
  } catch {
    return undefined;
  }
}

export function posixRelative(root: string, target: string): string {
  return path.relative(root, target).split(path.sep).join('/');
}

export function gatewaysInConfig(config: string): readonly GatewayPreset[] {
  return GATEWAYS.filter((gateway) => importPattern(gateway.import)?.test(config) === true);
}

export function observabilityInConfig(config: string): readonly ObservabilityPreset[] {
  return OBSERVABILITY.filter((preset) => importPattern(preset.import)?.test(config) === true);
}

function importPattern(line: string): RegExp | undefined {
  const parts = /^import \{ (\w+) \} from '([^']+)';$/u.exec(line);
  if (parts === null) return undefined;
  const [, name, specifier] = parts;
  const escaped = specifier!.replaceAll(/[.*+?^${}()|[\]\\/]/gu, '\\$&');
  return new RegExp(`import\\s*\\{[^}]*\\b${name!}\\b[^}]*\\}\\s*from\\s*['"]${escaped}['"]`, 'u');
}

export function configUsesLocalModel(config: string): boolean {
  return [...config.matchAll(/^\s*baseURL\s*:\s*['"`]([^'"`]+)['"`]/gmu)].some(([, url]) => {
    try {
      return isLoopbackHost(new URL(url!).hostname);
    } catch {
      return false;
    }
  });
}

export function configStartsApp(config: string): boolean {
  return config.split('\n').some((line) => !line.trimStart().startsWith('//') && /\bserver\s*\(/u.test(line));
}

export function configRunsScript(config: string, script: string): boolean {
  const name = script.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const pattern = new RegExp(`args\\s*:\\s*\\[\\s*(['"\`])run\\1\\s*,\\s*(['"\`])${name}\\2`, 'u');
  return config.split('\n').some((line) => !line.trimStart().startsWith('//') && pattern.test(line));
}
