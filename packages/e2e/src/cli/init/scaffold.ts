import { packageVersion } from '@e2e-dev/core/lib/internal/package-version';
import type { PackageManager } from '../../internal/package-manager.ts';
import { getEnginePreset, type EngineId, type EnginePreset } from './engines.ts';
import type { FrameworkApp } from './frameworks.ts';
import { dependencyRange, siblingDependency } from './versions.ts';
import { AI_DEPENDENCIES, renderExpression, type GatewayPreset } from './gateways.ts';
import type { ObservabilityPreset } from './observability.ts';

export interface ScaffoldModel {
  readonly gateway: GatewayPreset;
  readonly endpoint?: string;
  readonly model?: string;
}

function agentConfig(model: ScaffoldModel): string {
  const preset = model.gateway;
  const system = preset.field === 'model' ? "\n      system: 'You are a thorough QA agent. Verify every outcome.'," : '';
  return `  // ${preset.comment}
  agents: {
    default: {
      ${preset.field}: ${renderExpression(preset, model).replaceAll('\n', '\n      ')},${system}
    },
  },`;
}

export type NonEmpty<Item> = readonly [Item, ...Item[]];

interface ScaffoldTest {
  readonly name: string;
  readonly content: string;
}

export interface ScaffoldApp {
  readonly app: FrameworkApp;
  readonly manager: PackageManager;
}

const CI_CONSTANT = `// e2e reads CI the same way: unset, '', '0', and 'false' mean a local run.
const ci = !['', '0', 'false'].includes(process.env.CI?.trim().toLowerCase() ?? '');`;

const APP_SERVICE = 'app';
const APP_TARGET = ['{', `  engine: web({ app: { service: '${APP_SERVICE}' } }),`, '}'].join('\n');

function scriptServer(manager: PackageManager, script: string, url: URL, reuse: boolean): string {
  return `{ executable: '${manager}', args: ['run', '${script}'], port: ${url.port || '80'}, host: '${url.hostname}'${reuse ? ', reuseExisting: true' : ''}, autoStart: false }`;
}

function appServices({ app, manager }: ScaffoldApp): string {
  const url = new URL(app.url);
  const dev = scriptServer(manager, app.dev, url, true);
  const service = app.production === undefined
    ? [
      `    // The runner starts the ${app.framework} dev server, or uses one you already started on that port.`,
      `    ${APP_SERVICE}: server(${dev}),`,
    ]
    : [
      `    // ${app.framework}: the dev server here, or one you already started on that port.`,
      `    // CI serves the production build: run \`${manager} run ${app.production.build}\` before \`e2e run\`.`,
      `    ${APP_SERVICE}: server(ci`,
      `      ? ${scriptServer(manager, app.production.start, url, false)}`,
      `      : ${dev}),`,
    ];
  return ['  services: {', ...service, '  },'].join('\n');
}

function indentTail(text: string, prefix: string): string {
  return text.replaceAll('\n', `\n${prefix}`);
}

function targetsConfig(engines: NonEmpty<EnginePreset>, app: ScaffoldApp | undefined): string {
  const target = (preset: EnginePreset): string => (preset.id === 'web' && app !== undefined ? APP_TARGET : preset.target);
  const [engine, ...others] = engines;
  const settings = [...new Set(engines.flatMap((preset) => preset.settings))];
  if (others.length === 0) {
    return [
      ...(engine.targetComment === undefined ? [] : [`  // ${engine.targetComment}`]),
      `  targets: [${indentTail(target(engine), '  ')}],`,
      ...settings,
    ].join('\n');
  }
  return [
    '  targets: [',
    ...engines.flatMap((preset) => [
      ...(preset.targetComment === undefined ? [] : [`    // ${preset.targetComment}`]),
      `    ${indentTail(target(preset), '    ')},`,
    ]),
    '  ],',
    ...settings,
  ].join('\n');
}

export const TEST_FIXTURE_NAME = 'e2e-fixtures';

function exampleTests(engines: NonEmpty<EnginePreset>, provider: string | undefined): ScaffoldTest[] {
  const imports = `import { expect } from 'e2e';
import { test } from './${TEST_FIXTURE_NAME}.js';

`;
  return engines.map((preset) => {
    const options = engines.length === 1 ? '' : `{ platforms: ['${preset.platform}'] }, `;
    const agentExample = provider === undefined ? '' : `\n// Adapt and uncomment this example to use ${provider}.${preset.aiExample(options)}`;
    return {
      name: engines.length === 1 ? 'example' : preset.file,
      content: imports + preset.example(options) + agentExample,
    };
  });
}

const TEST_FIXTURE = `import { createTest } from 'e2e';
import config from '../e2e.config.js';

export const test = createTest(config);
export const { describe, beforeEach, afterEach, beforeAll, afterAll } = test;
`;

export function runnerDependency(): Readonly<Record<string, string>> {
  return { e2e: dependencyRange(packageVersion(import.meta.url, '../../../package.json', '0.0.0')) };
}

export function createScaffold(engineIds: NonEmpty<EngineId>, model: ScaffoldModel | undefined, app?: ScaffoldApp, observability?: ObservabilityPreset) {
  const [first, ...rest] = engineIds;
  const engines: NonEmpty<EnginePreset> = [getEnginePreset(first), ...rest.map(getEnginePreset)];
  const gateway = model?.gateway;
  const webApp = engines.some((engine) => engine.id === 'web') ? app : undefined;
  const imports = [
    webApp === undefined ? "import { defineConfig } from 'e2e';" : "import { defineConfig, server } from 'e2e';",
    ...engines.flatMap((engine) => engine.imports),
    ...(gateway === undefined ? [] : [gateway.import]),
    ...(observability === undefined ? [] : [observability.import]),
  ];
  const configFields = [
    ...(model === undefined ? [] : [agentConfig(model)]),
    ...(webApp === undefined ? [] : [appServices(webApp)]),
    targetsConfig(engines, webApp),
    ...(observability === undefined ? [] : [`  // ${observability.comment}\n  reporters: ['list', ${observability.expression}],`]),
  ];
  const preamble = webApp?.app.production === undefined ? '' : `${CI_CONSTANT}\n\n`;

  return {
    dependencies: {
      ...runnerDependency(),
      ...Object.fromEntries(engines.flatMap((engine) => Object.entries(engine.dependencies))),
      ...siblingDependency('@e2e-dev/core'),
      ...observability?.dependencies,
      ...(gateway === undefined ? {} : { ...(gateway.field === 'model' ? AI_DEPENDENCIES : {}), ...gateway.dependencies }),
    },
    config: `${imports.join('\n')}

${preamble}export default defineConfig({
${configFields.join('\n')}
});
`,
    fixture: TEST_FIXTURE,
    tests: exampleTests(engines, gateway?.label),
    needsAppUrl: engines.some((engine) => engine.needsAppUrl && !(engine.id === 'web' && webApp !== undefined)),
    startsApp: webApp !== undefined,
  };
}
