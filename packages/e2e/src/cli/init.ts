import * as clack from '@clack/prompts';
import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redactError } from '@e2e-dev/core/lib/run/secrecy';
import {
  detectPackageManager,
  detectWorkspacePackageManager,
  execCommand,
  installCommand,
  readPackageManifest,
  runScriptCommand,
  projectManager,
  type PackageManager,
} from '../internal/package-manager.ts';
import { CONFIG_NAMES, JS_CONFIG_NAMES } from '../config/names.ts';
import { shellArgument } from '../internal/shell.ts';
import { DOCS_URL } from './docs-url.ts';
import { initStarStrip } from './star.ts';
import {
  describeDuplicate,
  describeLinks,
  describeObstacles,
  findDuplicateSkills,
  findInstalledSkillDirs,
  findPackageSkillLinks,
  holdsCopyAfter,
  holdsSkill,
  linkReplaces,
  linkedAtSkillName,
  planSkillInstall,
  planSkillLink,
  replaceableLinks,
  SKILL_LOCATIONS,
  splitSkillDirs,
  type SkillInstall,
} from './init/agent-skill.ts';
import {
  CI_SERVICES,
  ciJobs,
  configRunsScript,
  configStartsApp,
  configTargets,
  configUsesLocalModel,
  detectCiService,
  detectMobileBuilds,
  findNodeVersionFile,
  findRepositoryRoot,
  hasJob,
  withoutJobNotices,
  gatewaysInConfig,
  observabilityInConfig,
  getCiService,
  GITLAB_PIPELINE,
  posixRelative,
  readNodeMajor,
  type CiFile,
  type CiJobs,
  type CiService,
  type CiTarget,
} from './init/ci.ts';
import { MCP_LOCATIONS, type CiChoice } from './init/choices.ts';
import { incompatiblePinnedRunner, missingConfigDependencies } from './init/config-dependencies.ts';
import { loadConfigModule } from '../config/load.ts';
import { getEnginePackages, getEnginePreset, getEnginePresets, DEFAULT_ENGINE_IDS, type EngineId } from './init/engines.ts';
import { detectFramework, productionScripts, type FrameworkApp, type FrameworkManifest } from './init/frameworks.ts';
import {
  copyExample,
  ExampleCopyCancelled,
  ExampleDownloadError,
  EXAMPLES,
  findExample,
  isEmptyDirectory,
  type ExampleCopy,
  type ExamplePreset,
} from './init/examples.ts';
import { GATEWAYS, importedName } from './init/gateways.ts';
import { chooseModel, DEFAULT_GATEWAY, offeredCatalog } from './init/model-choice.ts';
import type { ObservabilityPreset } from './init/observability.ts';
import { isCancelled } from './init/prompts.ts';
import { isCiMode } from '@e2e-dev/core/lib/config/ci';
import { isLoopbackHost } from '@e2e-dev/core/lib/internal/urls';
import { planAgentInstructions } from './init/agent-instructions.ts';
import { findRegisteredMcpFiles, linkOnPath, planMcpRegistration } from './init/mcp-config.ts';
import { addDependencies, addScripts, declaresDependency, describeManifestError, readPackage, serializePackage, type PackageManifest } from './init/package.ts';
import { createScaffold, runnerDependency, TEST_FIXTURE_NAME, type NonEmpty, type ScaffoldModel } from './init/scaffold.ts';
import { planGitignore, writeChanges, type InitWrites, type PlannedFile } from './init/write.ts';
import { MISSING_SKILL_MESSAGE, readSkillFiles } from './skill.ts';
import { playWordmark } from './wordmark.ts';
import type { InitOutcome, InitResult } from '../telemetry/events.ts';

export interface InitOptions {
  yes?: boolean;
  directory?: string;
  interactive?: boolean;
  example?: string | true;
  engines?: readonly EngineId[];
  gateway?: GatewayChoice;
  endpoint?: string;
  model?: string;
  skills?: readonly string[];
  mcp?: readonly string[];
  install?: boolean;
  ci?: CiChoice;
  continueWith?: readonly string[];
}

type InitRunOutcome = InitOutcome & { readonly exitCode: number; readonly ready: boolean };

const RUN_SCRIPT = 'test:e2e';
const SCRIPTS = { [RUN_SCRIPT]: 'e2e run' };

export type GatewayChoice = string;

type Answers = Pick<InitOptions, 'engines' | 'gateway' | 'skills' | 'mcp' | 'install' | 'ci'>;
type InitFacts = { -readonly [Key in keyof Omit<InitOutcome, 'result'>]: InitOutcome[Key] };
type ProjectPackage = ReturnType<typeof readPackage>;

export async function init(root: string, options: InitOptions = {}): Promise<InitRunOutcome> {
  if (options.interactive !== false) await playWordmark(process.stdout, { motion: options.yes !== true });
  clack.intro(options.directory === undefined ? 'e2e init' : `e2e init ${options.directory}`);
  const facts: InitFacts = {
    yes: options.yes === true,
    example: null,
    existingConfig: false,
    engine: null,
    gateway: null,
    skill: false,
    mcp: false,
    ci: null,
    install: false,
  };
  let exampleCopy: ExampleCopy | undefined;
  const done = (result: InitResult, exitCode: number, ready = false): InitRunOutcome => {
    if (result !== 'scaffolded' && result !== 'install-failed') exampleCopy?.remove();
    return { exitCode, ready, result, ...facts };
  };
  const cancel = (): InitRunOutcome => done('cancelled', cancelled());

  if (options.interactive === false && !options.yes) {
    clack.log.error(nonInteractiveMessage(options.example));
    return done('not-interactive', 2);
  }
  if (existsSync(root) && !statSync(root).isDirectory()) {
    clack.log.error(`${options.directory ?? root} is a file, not a directory`);
    return done('invalid-project', 2);
  }

  let example: ExamplePreset | undefined;
  if (options.example !== undefined) {
    if (!isEmptyDirectory(root)) {
      clack.log.error(
        `${options.directory ?? root} is not empty; --example needs a new or empty directory, such as e2e init my-app --example${options.example === true ? '' : ` ${options.example}`}`,
      );
      return done('invalid-project', 2);
    }
    if (options.example === true) {
      const picked = await clack.select<ExamplePreset>({
        message: 'Which example?',
        options: EXAMPLES.map((preset) => ({ value: preset, label: preset.label, hint: preset.runsOn })),
      });
      if (isCancelled(picked)) return cancel();
      example = picked;
    } else {
      example = findExample(options.example);
      if (example === undefined) {
        clack.log.error(`Unknown example ${options.example}`);
        return done('invalid-project', 2);
      }
    }
  }
  if (example !== undefined) {
    facts.example = example.id;
    const copied = await downloadExample(example, root);
    if (copied === 'cancelled') return done('cancelled', 130);
    if (copied === 'failed') return done('example-failed', 2);
    exampleCopy = copied;
  }
  const cwd = example === undefined ? root : path.join(root, example.project);

  let pkg: ProjectPackage;
  try {
    pkg = readPackage(cwd);
  } catch (cause) {
    clack.log.error(`${path.join(cwd, 'package.json')} could not be read: ${describeManifestError(cause)}; fix it before running e2e init`);
    return done('invalid-project', 2);
  }
  const bundledSkill = readSkillFiles();
  if (bundledSkill.length === 0) {
    clack.log.error(MISSING_SKILL_MESSAGE);
    return done('invalid-project', 2);
  }

  const existingConfig = CONFIG_NAMES.find((file) => existsSync(path.join(cwd, file)));
  const javascript = JS_CONFIG_NAMES.some((name) => name === existingConfig);
  facts.existingConfig = existingConfig !== undefined;
  if (existingConfig !== undefined && example === undefined) clack.log.warn(`Exists, not touching: ${existingConfig}`);

  const gitignore = planGitignore(cwd);
  const setup = await chooseSetup(cwd, options, facts, existingConfig, pkg, bundledSkill);
  if (setup === 'cancelled') return cancel();
  if (setup === 'invalid-project') return done(setup, 2);
  const { engines, model, observability, manager, given, skillDirs, skillInstalls, mcpFiles, mcpRegistrations } = setup;
  const project = planProjectFiles(cwd, pkg, existingConfig, example, setup);
  if (project === undefined) return done('invalid-project', 2);
  const { files, manifest, app, scaffold, existingConfigText } = project;

  const repositoryRoot = findRepositoryRoot(cwd, root);
  const pipeline = await choosePipeline({ cwd, repositoryRoot, existingConfig, manifest, engines, given, options, facts });
  if (pipeline === 'cancelled') return cancel();

  const instructions = planAgentInstructions(cwd, skillDirs, skillInstalls);
  for (const link of instructions.links) {
    clack.log.warn(`Symlink, not touching: ${link.relative} -> ${link.target} (e2e skill pointer)`);
  }
  for (const obstacle of instructions.obstacles) {
    clack.log.warn(`Broken, not touching: ${obstacle.relative} (${obstacle.reason})`);
  }
  const writes: InitWrites = { cwd, manager, files, skillDirs, skillInstalls, instructions, mcpFiles, mcpRegistrations, gitignore };
  const actions = describeChanges(writes, example, options.directory, pipeline?.relative);
  if (actions.length === 0) {
    clack.outro('Nothing to create; project already initialized');
    return done('already-initialized', 0);
  }

  if (!options.yes) {
    clack.log.info(['Changes:', ...actions.map((action) => `  - ${action}`)].join('\n'));
    const proceed = await clack.confirm({ message: 'Apply these changes?' });
    if (isCancelled(proceed) || !proceed) return cancel();
  }

  const install = given.install ?? await clack.confirm({ message: `Install dependencies with ${manager}?`, initialValue: true });
  if (isCancelled(install)) return cancel();
  facts.install = install;

  writeChanges(writes);
  const installed = install ? installDependencies(manager, cwd) : undefined;
  if (pipeline !== undefined) {
    await writePipeline({
      ...pipeline,
      repositoryRoot,
      cwd,
      model,
      observability,
      existingConfig,
      existingConfigText,
      newTargets: engines.map((id) => getEnginePreset(id).platform).map((platform) => ({ name: platform, platform })),
      newStartsApp: scaffold?.startsApp === true,
      webBuild: existingConfigText === undefined ? app?.production?.build : servedBuild(manifest, existingConfigText),
      dependsOn: (name) => declaresDependency(manifest, name),
    });
  }
  if (installed !== undefined && (installed.error !== undefined || installed.status !== 0)) {
    const reason = installed.error?.message ?? `exit ${installed.status ?? installed.signal}`;
    clack.log.error(`Installation failed (${reason}); retry with ${manager} install`);
    clack.outro('Scaffold saved');
    return done('install-failed', installed.signal === 'SIGINT' ? 130 : 2);
  }
  if (!javascript && !existsSync(path.join(cwd, 'tsconfig.json'))) {
    clack.log.info('No tsconfig.json; add one for editor completions on e2e.config.ts and tests/');
  }
  const { outro, ready } = nextSteps({ options, install, manager, engines, model, observability, app, example, manifest, existingConfig, needsAppUrl: scaffold?.needsAppUrl === true });
  clack.outro(outro);
  if (!ready && process.stdout.isTTY === true && !isCiMode(process.env)) process.stdout.write(initStarStrip(process.stdout.columns));
  return done('scaffolded', 0, ready);
}

function installDependencies(manager: PackageManager, cwd: string) {
  const { args, env } = installCommand(manager);
  return spawnSync(manager, args, { cwd, env: { ...process.env, ...env }, stdio: 'inherit', shell: process.platform === 'win32' });
}

function nonInteractiveMessage(example: InitOptions['example']): string {
  if (example === true) return `e2e init --example without a name asks which example and needs an interactive terminal; run it from a terminal, or name one with --yes: ${EXAMPLES.map(({ id }) => id).join(', ')}`;
  if (typeof example === 'string') return 'e2e init --example needs an interactive terminal; run it from a terminal, or pass --yes to copy the example without prompting (an example brings its own e2e.config.ts)';
  return 'e2e init needs an interactive terminal. For a new config without a provider choice, ask which login to use (Claude Code, Codex or GitHub Copilot) and wait for an answer. Then pass --yes --gateway <id> (see e2e init --help). Use none only for an explicit locator-only request. --yes alone defaults to web and Vercel AI Gateway without installing dependencies.';
}

async function chooseSetup(
  cwd: string,
  options: InitOptions,
  facts: InitFacts,
  existingConfig: string | undefined,
  pkg: ProjectPackage,
  bundledSkill: ReturnType<typeof readSkillFiles>,
) {
  const defaults: Answers = options.yes
    ? {
        engines: DEFAULT_ENGINE_IDS,
        gateway: DEFAULT_GATEWAY,
        skills: SKILL_LOCATIONS.map(({ dir }) => dir),
        mcp: MCP_LOCATIONS.map(({ file }) => file),
        install: false,
        ci: 'none',
      }
    : {};
  const packageLinks = findPackageSkillLinks(cwd);
  const installedSkillDirs = findInstalledSkillDirs(cwd);
  const foundSkillDirs = SKILL_LOCATIONS.map(({ dir }) => dir)
    .filter((dir) => installedSkillDirs.includes(dir) || packageLinks.some((link) => link.dir === dir));
  const workspace = detectWorkspacePackageManager(cwd);
  const rootLinks = path.resolve(workspace.root) === path.resolve(cwd) ? [] : findPackageSkillLinks(workspace.root);
  const foundMcpFiles = findRegisteredMcpFiles(cwd);
  const given = {
    engines: options.engines ?? defaults.engines,
    gateway: options.gateway ?? defaults.gateway,
    skills: options.skills ?? (foundSkillDirs.length > 0 ? foundSkillDirs : defaults.skills),
    mcp: options.mcp ?? (foundMcpFiles.length > 0 ? foundMcpFiles : defaults.mcp),
    install: options.install ?? defaults.install,
    ci: options.ci ?? defaults.ci,
  };

  let newEngines: NonEmpty<EngineId> | undefined;
  let model: ScaffoldModel | undefined;
  let observability: ObservabilityPreset | undefined;
  const configFlags = ([['engines', 'engine'], ['gateway', 'gateway'], ['endpoint', 'endpoint'], ['model', 'model']] as const)
    .filter(([option]) => options[option] !== undefined)
    .map(([, flag]) => `--${flag}`);
  if (existingConfig !== undefined && configFlags.length > 0) {
    clack.log.warn(`Ignoring ${configFlags.join(', ')}: ${existingConfig} exists, and these apply to a new config only`);
  }
  if (existingConfig === undefined) {
    const selectedEngines = given.engines ?? await clack.multiselect<EngineId>({
      message: 'Which engines?',
      options: getEnginePresets().map(({ id, label, hint }) => ({ value: id, label, hint })),
      initialValues: [...DEFAULT_ENGINE_IDS],
      required: true,
    });
    if (isCancelled(selectedEngines)) return 'cancelled' as const;
    const [firstEngine, ...otherEngines] = getEnginePresets().map(({ id }) => id).filter((id) => selectedEngines.includes(id));
    if (firstEngine === undefined) {
      clack.log.error(`A new config needs at least one engine: pick one, or pass --engine with ${getEnginePresets().map(({ id }) => id).join(', ')}`);
      return 'invalid-project' as const;
    }
    newEngines = [firstEngine, ...otherEngines];
    for (const { label, host } of newEngines.map(getEnginePreset)) {
      if (host !== undefined && host !== os.platform()) clack.log.warn(`${label} does not run on this operating system: pick the other targets here with --target`);
    }

    const catalog = options.yes ? undefined : await offeredCatalog();
    if (isCancelled(catalog)) return 'cancelled' as const;
    const chosen = await chooseModel({ gateway: given.gateway, endpoint: options.endpoint, model: options.model, yes: options.yes === true }, catalog?.gateways ?? GATEWAYS);
    if (isCancelled(chosen)) return 'cancelled' as const;
    model = chosen;
    facts.engine = newEngines.join(',');
    facts.gateway = model?.gateway.id ?? 'none';
    const reporter = await chooseObservability(catalog?.observability ?? [], model);
    if (isCancelled(reporter)) return 'cancelled' as const;
    observability = reporter;
  }
  const engines: readonly EngineId[] = newEngines ?? [];

  const skillDirs = given.skills ?? await askLocations(
    SKILL_LOCATIONS.map(({ dir, hint }) => ({ value: dir, hint })),
    'Install the e2e skill for coding agents?',
  );
  if (isCancelled(skillDirs)) return 'cancelled' as const;
  facts.skill = skillDirs.length > 0;
  const duplicates = findDuplicateSkills(cwd, packageLinks);
  for (const link of packageLinks.filter((found) => skillDirs.includes(found.dir))) {
    if (duplicates.includes(link)) clack.log.warn(describeDuplicate(link));
    else clack.log.info(`Linked to the installed e2e, not touching: ${link.dir}/${link.name}`);
  }
  const unwritten = packageLinks.length === 0 && rootLinks.length === 0 ? [] : skillDirs.filter((dir) =>
    packageLinks.some((link) => link.dir === dir) ? !holdsSkill(cwd, dir) : !installedSkillDirs.includes(dir),
  );
  for (const dir of unwritten.filter((missing) => !packageLinks.some((link) => link.dir === missing))) {
    clack.log.info(packageLinks.length > 0
      ? `Not copying the skill into ${dir}: the package manager links it from the installed e2e in this project; create the folder and install again to link it there`
      : `Not copying the skill into ${dir}: the package manager links it from the installed e2e at the workspace root, in ${rootLinks.map((link) => posixRelative(cwd, path.join(workspace.root, link.dir, link.name))).join(' and ')}`);
  }
  const { copies, links } = splitSkillDirs(skillDirs.filter((dir) => !linkedAtSkillName(packageLinks, dir) && !unwritten.includes(dir)));
  const plannedCopies = planSkillInstall(cwd, copies, bundledSkill);
  const skillInstalls: SkillInstall[] = [];
  for (const planned of plannedCopies) {
    const proceed = await confirmSkillInstall(planned, options.yes);
    if (isCancelled(proceed)) return 'cancelled' as const;
    if (proceed) skillInstalls.push(planned);
  }
  for (const { dir, linksTo } of links) {
    const planned = planSkillLink(cwd, dir, linksTo, bundledSkill, holdsCopyAfter(linksTo, plannedCopies, skillInstalls));
    if (planned === undefined) continue;
    const proceed = await confirmSkillInstall(planned, options.yes);
    if (isCancelled(proceed)) return 'cancelled' as const;
    if (proceed) skillInstalls.push(planned);
  }

  const mcpFiles = given.mcp ?? await askLocations(
    MCP_LOCATIONS.map(({ file, hint }) => ({ value: file, hint })),
    'Register the e2e MCP server for coding agents?',
  );
  if (isCancelled(mcpFiles)) return 'cancelled' as const;
  facts.mcp = mcpFiles.length > 0;
  const own = detectPackageManager(cwd, pkg.manifest.packageManager);
  const project = workspace.manager === own || isInstalled(workspace.manager, workspace.root) ? workspace : projectManager(own, cwd);
  const { manager } = project;
  if (manager !== workspace.manager) clack.log.warn(`This workspace uses ${workspace.manager}, which was not found on this machine; continuing with ${manager}`);
  let mcpRegistrations: ReturnType<typeof planMcpRegistration>['registrations'];
  try {
    const plan = planMcpRegistration(cwd, mcpFiles, project);
    mcpRegistrations = plan.registrations;
    for (const link of plan.links) {
      clack.log.warn(`Symlink, not touching: ${link.relative} -> ${link.target} (e2e mcp server)`);
    }
  } catch (cause) {
    clack.log.error(cause instanceof Error ? cause.message : String(cause));
    return 'invalid-project' as const;
  }
  return { given, engines, newEngines, model, observability, manager, skillDirs, skillInstalls, mcpFiles, mcpRegistrations };
}

async function chooseObservability(presets: readonly ObservabilityPreset[], model: ScaffoldModel | undefined): Promise<ObservabilityPreset | undefined | symbol> {
  const taken = model === undefined ? undefined : importedName(model.gateway.import);
  const pinned = model?.gateway.dependencies ?? {};
  const repins = (preset: ObservabilityPreset): boolean =>
    Object.entries(preset.dependencies).some(([name, range]) => Object.hasOwn(pinned, name) && pinned[name] !== range);
  const offered = presets.filter((preset) => importedName(preset.import) !== taken && !repins(preset));
  const [first] = offered;
  if (first === undefined) return undefined;
  const id = await clack.select<string>({
    message: 'Set up test observability? No API key needed during setup.',
    initialValue: first.id,
    options: [
      ...offered.map((preset) => ({ value: preset.id, label: preset.label, hint: preset.hint })),
      { value: 'none', label: 'Skip for now', hint: 'local reports only; add observability later' },
    ],
  });
  if (isCancelled(id)) return id;
  return offered.find((preset) => preset.id === id);
}

function planProjectFiles(
  cwd: string,
  pkg: ProjectPackage,
  existingConfig: string | undefined,
  example: ExamplePreset | undefined,
  setup: { engines: readonly EngineId[]; newEngines: NonEmpty<EngineId> | undefined; manager: PackageManager; model: ScaffoldModel | undefined; observability: ObservabilityPreset | undefined },
) {
  const { engines, newEngines, manager, model, observability } = setup;
  const framework = existingConfig === undefined && engines.includes('web')
    ? detectFramework({ manifest: pkg.manifest, readFile: (name) => readProjectFile(cwd, name) })
    : undefined;
  const app = framework?.kind === 'app' ? framework : undefined;
  if (framework?.kind === 'app') {
    clack.log.info(describeApp(framework, manager));
  } else if (framework?.kind === 'unsupported') {
    clack.log.warn(`Found ${framework.framework}, but ${framework.reason}; set the web engine's app.url, or add a server() service and open it with web({ app: { service } }) in e2e.config.ts, see ${DOCS_URL}${framework.docs}`);
  }
  const fixturePath = path.join(cwd, 'tests', `${TEST_FIXTURE_NAME}.ts`);
  const fixtureRelative = posixRelative(cwd, fixturePath);
  if (example === undefined && newEngines !== undefined) {
    const blocker = fixtureBlocker(cwd, pkg.manifest, fixturePath);
    if (blocker !== undefined) {
      clack.log.error(blocker);
      return undefined;
    }
  }
  const scaffold = newEngines === undefined ? undefined : createScaffold(newEngines, model, app === undefined ? undefined : { app, manager }, observability);
  const plannedFixture: PlannedFile | undefined = scaffold === undefined
    ? undefined
    : { relative: fixtureRelative, content: scaffold.fixture, existing: false };
  const tests = scaffold === undefined
    ? []
    : scaffold.tests.map((test) => ({ relative: posixRelative(cwd, path.join(cwd, 'tests', `${test.name}.e2e.ts`)), content: test.content }));
  const newTests = tests.filter((test) => !existsSync(path.join(cwd, test.relative)));
  if (example === undefined) {
    for (const test of tests) {
      if (!newTests.includes(test)) clack.log.warn(`Exists, not touching: ${test.relative}`);
    }
  }
  const existingConfigText = existingConfig === undefined ? undefined : readFileSync(path.join(cwd, existingConfig), 'utf8');
  const imported = existingConfig === undefined || existingConfigText === undefined
    ? undefined
    : missingConfigDependencies({ cwd, config: existingConfig, source: existingConfigText, manifest: pkg.manifest, manager });
  if (imported?.warning !== undefined) clack.log.warn(imported.warning);
  const dependencies = addDependencies(pkg.manifest, { ...(scaffold?.dependencies ?? runnerDependency()), ...imported?.dependencies });
  const { manifest, additions: scripts } = addScripts(dependencies.manifest, SCRIPTS);
  if (example === undefined && dependencies.additions.length > 0) {
    clack.log.info(`Add dev dependencies: ${dependencies.additions.map(([name, version]) => `${name}@${version}`).join(', ')}`);
  }
  if (example === undefined && scripts.length > 0) {
    clack.log.info(`Add scripts: ${scripts.map(([name, command]) => `${name} (${command})`).join(', ')}`);
  }

  const files: readonly PlannedFile[] = example !== undefined ? [] : [
    ...(pkg.original === undefined || dependencies.additions.length > 0 || scripts.length > 0
      ? [{ relative: 'package.json', content: serializePackage(manifest, pkg.original), existing: pkg.original !== undefined }]
      : []),
    ...(scaffold === undefined ? [] : [{ relative: 'e2e.config.ts', content: scaffold.config, existing: false }]),
    ...(plannedFixture === undefined ? [] : [plannedFixture]),
    ...newTests.map((test) => ({ ...test, existing: false })),
  ];
  return { files, manifest, app, scaffold, existingConfigText };
}

async function choosePipeline(input: {
  cwd: string;
  repositoryRoot: string;
  existingConfig: string | undefined;
  manifest: PackageManifest;
  engines: readonly EngineId[];
  given: { ci: CiChoice | undefined };
  options: InitOptions;
  facts: InitFacts;
}) {
  const { cwd, repositoryRoot, existingConfig, manifest, engines, given, options, facts } = input;
  const engineInstalled = existingConfig === undefined
    ? engines.some((id) => hasJob(getEnginePreset(id).platform))
    : Object.keys(getEnginePackages(({ platform }) => hasJob(platform))).some((name) => declaresDependency(manifest, name));
  const setUp = CI_SERVICES.some((service) => service.locate(repositoryRoot).existing);
  let ci: CiChoice = 'none';
  if (engineInstalled && (given.ci !== undefined || !setUp)) {
    const chosen = given.ci ?? await clack.select<CiChoice>({
      message: 'Add a CI pipeline that runs the tests?',
      initialValue: detectCiService(repositoryRoot) ?? 'none',
      options: [
        ...CI_SERVICES.map(({ id, label, hint }) => ({ value: id, label, hint })),
        { value: 'none', label: 'None', hint: `another CI service: ${DOCS_URL}/ci` },
      ],
    });
    if (isCancelled(chosen)) return 'cancelled' as const;
    ci = chosen;
    facts.ci = ci;
  } else if (!engineInstalled && options.ci !== undefined && options.ci !== 'none') {
    clack.log.warn(`Ignoring --ci: init writes a pipeline for web, iOS, and Android targets, and the project has none; see ${DOCS_URL}${getCiService(options.ci).docs}`);
  }
  const ciService = ci === 'none' ? undefined : getCiService(ci);
  const ciFile = ciService?.locate(repositoryRoot);
  const ciRelative = ciFile === undefined ? '' : posixRelative(cwd, path.join(repositoryRoot, ciFile.file));
  if (ciFile?.existing === true) clack.log.warn(`Exists, not touching: ${ciRelative}`);
  const ciLink = ciFile === undefined || ciFile.existing ? undefined : linkOnPath(repositoryRoot, path.join(repositoryRoot, ciFile.file));
  if (ciLink !== undefined) clack.log.warn(`Symlink, not touching: ${ciLink.relative} -> ${ciLink.target} (${ciRelative})`);
  if (ciService === undefined || ciFile === undefined || ciFile.existing || ciLink !== undefined) return undefined;
  return { service: ciService, file: ciFile, relative: ciRelative };
}

function describeChanges(writes: InitWrites, example: ExamplePreset | undefined, directory: string | undefined, ciRelative: string | undefined): string[] {
  const { files, skillInstalls, instructions, mcpRegistrations, gitignore } = writes;
  return [
    ...(example === undefined ? [] : [`Keep the ${example.id} example in ${directory ?? 'this directory'} (cancelling removes it)`]),
    ...files.map((file) => `${file.existing ? 'Update' : 'Create'} ${file.relative}`),
    ...skillInstalls.map((install) => {
      if (install.kind === 'link') return `Link ${install.relative} -> ${install.target}${linkReplaces(install, 'replacing')}`;
      if (install.links.length > 0) return `Replace ${install.relative}/`;
      return `${install.existing ? 'Update' : 'Create'} ${install.relative}/`;
    }),
    ...instructions.writes.map((write) => `${write.existing ? 'Update' : 'Create'} ${write.relative}`),
    ...mcpRegistrations.map((registration) => `${registration.existing ? 'Update' : 'Create'} ${registration.relative}`),
    ...(gitignore.missing.length > 0 ? ['Update .gitignore'] : []),
    ...(ciRelative === undefined ? [] : [`Create ${ciRelative}`]),
  ];
}

function nextSteps(input: {
  options: InitOptions;
  install: boolean;
  manager: PackageManager;
  engines: readonly EngineId[];
  model: ScaffoldModel | undefined;
  observability: ObservabilityPreset | undefined;
  app: FrameworkApp | undefined;
  example: ExamplePreset | undefined;
  manifest: PackageManifest;
  existingConfig: string | undefined;
  needsAppUrl: boolean;
}): { outro: string; ready: boolean } {
  const { options, install, manager, engines, model, observability, app, example, manifest, existingConfig, needsAppUrl } = input;
  const runCommand = /^e2e run(?:\s|$)/u.test(manifest.scripts?.[RUN_SCRIPT] ?? '')
    ? runScriptCommand(manager, RUN_SCRIPT)
    : execCommand(manager, 'e2e run');
  const subscription = model?.gateway.login;
  const signIn = model?.gateway.keys?.some((key) => (process.env[key] ?? '') !== '') === true ? undefined : model?.gateway.signIn;
  const signInStep = signIn === undefined ? undefined : `${signIn} to sign in`;
  const projectDir = example === undefined || example.project === '.'
    ? options.directory
    : path.join(options.directory ?? '.', example.project);
  const setup = [
    projectDir === undefined ? undefined : `cd ${shellArgument(projectDir)}`,
    install ? undefined : `${manager} install`,
    subscription === undefined ? undefined : execCommand(manager, `e2e login ${subscription}`),
  ].filter((step) => step !== undefined);
  const configSteps = options.continueWith === undefined ? missingKeySteps(observability?.keys ?? []) : continueSteps(engines, model, observability);
  const appSteps = [
    example?.build === true ? `build and install the app as ${example.project === '.' ? '' : '../'}README.md describes` : undefined,
    ...(existingConfig === undefined ? configSteps : []),
  ].filter((step) => step !== undefined);
  const before = [...setup, ...(signInStep === undefined ? [] : [signInStep]), ...appSteps];
  if (options.continueWith !== undefined) {
    const command = options.continueWith.map(shellArgument).join(' ');
    if (setup.length === 0 && appSteps.length === 0) {
      if (app !== undefined) return { outro: `Starting ${command} on ${app.url}`, ready: true };
      const target = needsAppUrl ? ` on ${process.env['APP_URL'] ?? 'http://localhost:3000'} (set APP_URL for another URL)` : '';
      return { outro: `Starting ${command}${target}`, ready: true };
    }
    const appUrl = needsAppUrl && process.env['APP_URL'] === undefined ? 'APP_URL=http://localhost:3000 ' : '';
    return { outro: `Next: ${[...before, `${appUrl}${execCommand(manager, command)}`].join(', then ')}`, ready: false };
  }
  const last = example === undefined ? runCommand : runScriptCommand(manager, example.script);
  const appUrl = example === undefined && needsAppUrl ? 'APP_URL=http://localhost:3000 ' : '';
  return { outro: `Next: ${[...before, `${appUrl}${last}`].join(', then ')}`, ready: false };
}

async function downloadExample(example: ExamplePreset, root: string): Promise<ExampleCopy | 'cancelled' | 'failed'> {
  const interrupt = new AbortController();
  const spinner = clack.spinner({ onCancel: () => interrupt.abort() });
  spinner.start(`Downloading the ${example.id} example from GitHub`);
  let fellBack: string | undefined;
  let copy: ExampleCopy;
  try {
    copy = await copyExample(example, root, {
      onFallback: (tag) => {
        fellBack = tag;
      },
      signal: interrupt.signal,
    });
  } catch (cause) {
    if (cause instanceof ExampleCopyCancelled) {
      clack.cancel('Cancelled; no changes were made');
      return 'cancelled';
    }
    spinner.error(`Could not download the ${example.id} example`);
    const reason = cause instanceof ExampleDownloadError ? cause.message : String(cause);
    clack.log.error(`${reason}; check the connection and retry, or copy it from https://github.com/e2e-inc/e2e/tree/main/examples/${example.id}`);
    return 'failed';
  }
  spinner.stop(`Copied the ${example.id} example (${copy.ref})`);
  if (fellBack !== undefined) clack.log.warn(`GitHub has no ${fellBack} tag; used the examples on main`);
  return copy;
}

interface PlannedWorkflow {
  readonly content: string;
  readonly secrets: readonly string[];
  readonly logins: readonly string[];
  readonly startsApp: boolean;
  readonly localModel: boolean;
}

function planWorkflow(input: {
  readonly service: CiService;
  readonly cwd: string;
  readonly repositoryRoot: string;
  readonly model: ScaffoldModel | undefined;
  readonly observability: ObservabilityPreset | undefined;
  readonly existingConfigText: string | undefined;
  readonly jobs: CiJobs;
  readonly jobSuffix: string | undefined;
  readonly newStartsApp: boolean;
  readonly webBuild: string | undefined;
}): PlannedWorkflow {
  const { cwd, repositoryRoot } = input;
  const { manager, root: installRoot, yarnBerry } = detectWorkspacePackageManager(cwd);
  const packageManagerField = readPackageManifest(installRoot)?.['packageManager'];
  const packageManager = typeof packageManagerField === 'string' ? packageManagerField : '';
  const chosenGateways = input.model === undefined ? [] : [input.model.gateway];
  const gateways = input.existingConfigText === undefined ? chosenGateways : gatewaysInConfig(input.existingConfigText);
  const chosenReporters = input.observability === undefined ? [] : [input.observability];
  const reporters = input.existingConfigText === undefined ? chosenReporters : observabilityInConfig(input.existingConfigText);
  const secrets = [...new Set([...gateways, ...reporters].flatMap((preset) => preset.keys?.slice(0, 1) ?? []))];
  const nodeVersionFile = findNodeVersionFile(cwd, repositoryRoot);
  const nodeMajor = nodeVersionFile === undefined ? undefined : readNodeMajor(nodeVersionFile);
  const content = input.service.render({
    manager,
    projectDir: posixRelative(repositoryRoot, cwd),
    installDir: posixRelative(repositoryRoot, installRoot),
    ...(nodeVersionFile === undefined ? {} : { nodeVersionFile: posixRelative(repositoryRoot, nodeVersionFile) }),
    ...(nodeMajor === undefined ? {} : { nodeMajor }),
    ...(manager === 'pnpm' && !packageManager.startsWith('pnpm@') ? { pnpmVersion: localPnpmMajor() } : {}),
    yarnBerry,
    ...(manager === 'bun' && !existsSync(path.join(installRoot, 'bun.lock')) && existsSync(path.join(installRoot, 'bun.lockb')) ? { lockfile: 'bun.lockb' } : {}),
    secrets,
    jobs: input.jobs,
    ...(input.webBuild === undefined ? {} : { webBuild: input.webBuild }),
    ...(input.jobSuffix === undefined ? {} : { jobSuffix: input.jobSuffix }),
  });
  return {
    content,
    secrets,
    logins: gateways.filter((gateway) => gateway.login !== undefined).map((gateway) => gateway.label),
    startsApp: input.existingConfigText === undefined ? input.newStartsApp : configStartsApp(input.existingConfigText),
    localModel: input.existingConfigText === undefined
      ? input.model?.endpoint !== undefined && isLoopbackHost(new URL(input.model.endpoint).hostname)
      : configUsesLocalModel(input.existingConfigText),
  };
}

async function readTargets(configPath: string): Promise<CiTarget[] | undefined> {
  try {
    return configTargets(await loadConfigModule(configPath));
  } catch (cause) {
    clack.log.warn(`Could not read the targets of ${path.basename(configPath)}: ${redactError(cause instanceof Error ? cause.message : String(cause))}`);
    return undefined;
  }
}

async function writePipeline(input: {
  readonly service: CiService;
  readonly file: CiFile;
  readonly relative: string;
  readonly repositoryRoot: string;
  readonly cwd: string;
  readonly model: ScaffoldModel | undefined;
  readonly observability: ObservabilityPreset | undefined;
  readonly existingConfig: string | undefined;
  readonly existingConfigText: string | undefined;
  readonly newTargets: readonly CiTarget[];
  readonly newStartsApp: boolean;
  readonly webBuild: string | undefined;
  readonly dependsOn: (name: string) => boolean;
}): Promise<void> {
  const { service, file, relative, cwd, existingConfigText } = input;
  const targets = input.existingConfig === undefined ? input.newTargets : await readTargets(path.join(cwd, input.existingConfig));
  let jobs: CiJobs;
  if (targets !== undefined) {
    jobs = ciJobs(targets, detectMobileBuilds(cwd, input.dependsOn));
  } else if (input.dependsOn('@e2e-dev/web') && !Object.keys(getEnginePackages(({ id }) => id !== 'web')).some(input.dependsOn)) {
    clack.log.warn(`The pipeline runs every target in one web job; run e2e init again once ${input.existingConfig} loads to split them`);
    jobs = { web: 'all' };
  } else {
    clack.log.warn(`No pipeline: the jobs are split by the config's targets; run e2e init again once ${input.existingConfig} loads`);
    return;
  }
  for (const notice of targets === undefined ? [] : withoutJobNotices(targets)) {
    clack.log.warn(notice);
  }
  if (jobs.web === undefined && jobs.ios === undefined && jobs.android === undefined) {
    clack.log.warn(`No web, iOS, or Android target to run in CI, so no pipeline; see ${DOCS_URL}/ci`);
    return;
  }
  const workflow = planWorkflow({
    service,
    cwd,
    repositoryRoot: input.repositoryRoot,
    model: input.model,
    observability: input.observability,
    existingConfigText,
    jobs,
    jobSuffix: file.jobSuffix,
    newStartsApp: input.newStartsApp,
    webBuild: input.webBuild,
  });
  const absolute = path.join(input.repositoryRoot, file.file);
  mkdirSync(path.dirname(absolute), { recursive: true });
  writeFileSync(absolute, workflow.content, 'utf8');
  clack.log.success(`Created ${relative} (${service.label})`);
  if (file.include !== undefined) {
    clack.log.warn(`${GITLAB_PIPELINE} exists, not touching it; add this to it to run the e2e jobs:\n${file.include}`);
  }
  if (file.note !== undefined) clack.log.warn(file.note);
  for (const secret of workflow.secrets) clack.log.info(service.secretHint(secret));
  for (const login of workflow.logins) {
    clack.log.warn(`${login} signs in on this machine only, so agent steps fail in CI; use a gateway with an API key there, see ${DOCS_URL}/ci#model-credentials`);
  }
  for (const [platform, label, artifact] of [['ios', 'iOS', 'a .app for the simulator under build/'], ['android', 'Android', 'an APK at android/app/build/outputs/apk/release/app-release.apk']] as const) {
    if (jobs[platform]?.build.kind === 'custom') {
      clack.log.warn(`The ${label} job's build step is a placeholder that fails: replace it in ${relative} with your app's build, ${artifact}`);
    }
  }
  if (service.id === 'gitlab' && (jobs.ios !== undefined || jobs.android !== undefined)) {
    clack.log.warn(`GitLab's hosted runners can't run a simulator or an emulator: the mobile jobs need self-managed runners; set their tags in ${relative}, see ${DOCS_URL}/ci/gitlab#ios-and-android`);
    if (!(existingConfigText ?? '').includes('E2E_DEVICE')) {
      clack.log.warn('The GitLab mobile jobs boot a device of their own and name it in E2E_DEVICE: set device: process.env.E2E_DEVICE in each mobile() target');
    }
  }
  if (workflow.localModel) {
    clack.log.warn(`The model endpoint is on this machine, so agent steps fail in CI; point it at a server the runner can reach, see ${DOCS_URL}/ci#model-credentials`);
  }
  if (jobs.web !== undefined && !workflow.startsApp) {
    clack.log.warn(`Nothing starts the app in CI: declare it as a server() service in e2e.config.ts so the runner starts it, see ${DOCS_URL}/web#starting-your-app`);
  }
}

function describeApp(app: FrameworkApp, manager: PackageManager): string {
  const production = app.production === undefined
    ? ''
    : `, and ${runScriptCommand(manager, app.production.start)} in CI after ${runScriptCommand(manager, app.production.build)}`;
  return `Found ${app.framework}: the web target starts ${runScriptCommand(manager, app.dev)} on ${app.url}${production}`;
}

function servedBuild(manifest: FrameworkManifest, config: string): string | undefined {
  const scripts = productionScripts(manifest);
  return scripts !== undefined && configRunsScript(config, scripts.start) ? scripts.build : undefined;
}

function fixtureBlocker(cwd: string, manifest: PackageManifest, fixturePath: string): string | undefined {
  const pinnedRunner = incompatiblePinnedRunner(manifest);
  if (pinnedRunner !== undefined) {
    return `package.json pins e2e@${pinnedRunner}, which predates createTest(); upgrade e2e to ^0.27.0 or run your project's own e2e init`;
  }
  const fixtureRelative = posixRelative(cwd, fixturePath);
  const fixtureLink = linkOnPath(cwd, fixturePath);
  if (fixtureLink !== undefined) {
    return `Cannot write ${fixtureRelative}: symlink at ${fixtureLink.relative} -> ${fixtureLink.target}; remove or replace it before running e2e init`;
  }
  const testsDir = path.dirname(fixturePath);
  if (existsSync(testsDir)) {
    if (!statSync(testsDir).isDirectory()) {
      return `Cannot write ${fixtureRelative}: tests is not a directory; move or remove it before running e2e init`;
    }
    try {
      accessSync(testsDir, process.platform === 'win32' ? constants.W_OK : constants.W_OK | constants.X_OK);
    } catch {
      return `Cannot write ${fixtureRelative}: tests directory is not writable; fix its permissions before running e2e init`;
    }
  }
  for (const extension of ['ts', 'tsx', 'js', 'jsx', 'mts', 'mjs', 'cts', 'cjs']) {
    const candidate = path.join(testsDir, `${TEST_FIXTURE_NAME}.${extension}`);
    if (existsSync(candidate) || linkOnPath(cwd, candidate) !== undefined) {
      return `${posixRelative(cwd, candidate)} already exists; move or remove it before running e2e init`;
    }
  }
  return undefined;
}

function readProjectFile(cwd: string, name: string): string | undefined {
  try {
    const file = path.join(cwd, name);
    return statSync(file).isFile() ? readFileSync(file, 'utf8') : undefined;
  } catch {
    return undefined;
  }
}

function isInstalled(manager: PackageManager, workspaceRoot: string): boolean {
  return spawnSync(manager, ['--version'], { cwd: workspaceRoot, stdio: 'ignore', shell: process.platform === 'win32' }).status === 0;
}

function localPnpmMajor(): string {
  const result = spawnSync('pnpm', ['--version'], { encoding: 'utf8', shell: process.platform === 'win32' });
  const major = /^(\d+)\./u.exec((result.stdout ?? '').trim())?.[1];
  return major ?? 'latest';
}

function continueSteps(engines: readonly EngineId[], model: ScaffoldModel | undefined, observability: ObservabilityPreset | undefined): string[] {
  const keys = model === undefined || model.gateway.signIn !== undefined ? [] : model.gateway.keys ?? [];
  return [
    ...(model === undefined ? ['add a model to agents in e2e.config.ts'] : []),
    ...missingKeySteps(keys, observability?.keys ?? []),
    ...engines.flatMap((id) => getEnginePreset(id).pointAtApp ?? []),
  ];
}

function missingKeySteps(...credentials: readonly (readonly string[])[]): string[] {
  const unset = credentials.filter((keys) => !keys.some((key) => process.env[key] !== undefined));
  return [...new Set(unset.flatMap((keys) => keys.slice(0, 1).map((key) => `set ${key}`)))];
}

async function confirmSkillInstall(planned: SkillInstall, yes: boolean | undefined): Promise<boolean | symbol> {
  if (planned.obstacles.length > 0) {
    clack.log.warn(`Broken, not touching: ${describeObstacles(planned)}`);
    return false;
  }
  if (planned.links.length === 0) return true;
  if (yes || !replaceableLinks(planned)) {
    clack.log.warn(`Symlink, not touching: ${describeLinks(planned)}`);
    return false;
  }
  const replacement = planned.kind === 'link' ? `a link to ${planned.target}` : 'a copy of the skill';
  return clack.confirm({ message: `Replace the symlink ${describeLinks(planned)} with ${replacement}?`, initialValue: false });
}

async function askLocations(
  locations: readonly { readonly value: string; readonly hint: string }[],
  message: string,
): Promise<readonly string[] | symbol> {
  return clack.multiselect<string>({
    message,
    options: locations.map(({ value, hint }) => ({ value, label: value, hint })),
    initialValues: locations.map((location) => location.value),
    required: false,
  });
}

function cancelled(): number {
  clack.cancel('Cancelled; no changes were made');
  return 0;
}
