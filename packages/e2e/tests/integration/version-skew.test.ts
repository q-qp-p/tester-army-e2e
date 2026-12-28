import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, expect, it } from 'vitest';
import { stubEngine } from '../helpers/fake-engine.ts';

const coreRoot = fileURLToPath(new URL('../../../core', import.meta.url));
const e2eRoot = fileURLToPath(new URL('../..', import.meta.url));
const e2eEntry = pathToFileURL(path.join(e2eRoot, 'dist', 'index.js')).href;
const cliBin = path.join(e2eRoot, 'dist', 'cli', 'bin.js');
const { version } = JSON.parse(readFileSync(path.join(coreRoot, 'package.json'), 'utf8')) as { version: string };
const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'e2e-version-skew-')));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const loaderModule = '../../dist/config/load.js';
const collectModule = '../../dist/collect/collect.js';
const resolveModule = '../../dist/config/resolve-run.js';
const { loadConfigModule } = (await import(loaderModule)) as typeof import('../../src/config/load.ts');
const { collect } = (await import(collectModule)) as typeof import('../../src/collect/collect.ts');
const { resolveConfig } = (await import(resolveModule)) as typeof import('../../src/config/resolve-run.ts');

function install(name: string, copied: string, packageName = '@e2e-dev/core'): string {
  const root = path.join(dir, name);
  cpSync(path.join(coreRoot, 'dist'), path.join(root, 'dist'), { recursive: true });
  writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: packageName, version: copied, type: 'module' }));
  return root;
}

function runPair(first: string, second: string, body: string): string {
  const script = `
const a = await import(${JSON.stringify(first)});
try {
  const b = await import(${JSON.stringify(second)});
  ${body}
} catch (error) {
  console.log(error.code + ': ' + error.message);
}`;
  return execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' }).trim();
}

it('lets two copies of one version share their slots', () => {
  const a = pathToFileURL(path.join(install('same-a', version), 'dist', 'internal', 'realm-slot.js')).href;
  const b = pathToFileURL(path.join(install('same-b', version), 'dist', 'internal', 'realm-slot.js')).href;
  expect(
    runPair(a, b, `a.realmSlot('e2e.version-skew-test').set(globalThis, 'shared'); console.log(b.realmSlot('e2e.version-skew-test').get(globalThis));`),
  ).toBe('shared');
});

it('refuses a skewed @e2e-dev/core/engine loaded after e2e, naming both', () => {
  const skewedRoot = install('skewed-entry', '0.0.0-other');
  const skewedEngine = pathToFileURL(path.join(skewedRoot, 'dist', 'engine', 'index.js')).href;
  const output = runPair(e2eEntry, skewedEngine, `console.log('unexpected');`);
  expect(output).toContain(`INVALID_CONFIG: @e2e-dev/core 0.0.0-other (${skewedRoot})`);
  expect(output).toContain(`@e2e-dev/core ${version} (${coreRoot})`);
  expect(output).toContain('npm ls e2e @e2e-dev/core');
  expect(output).not.toContain('~/.e2e/engines');
});

it('ignores a manifest whose package name is not @e2e-dev/core', () => {
  const bundledRoot = install('bundled', '9.9.9', 'some-other-package');
  const bundledSlot = pathToFileURL(path.join(bundledRoot, 'dist', 'internal', 'realm-slot.js')).href;
  expect(runPair(e2eEntry, bundledSlot, `console.log(typeof b.realmSlot);`)).toBe('function');
});

it('claims the loaded version on process so VM realms sharing process share the guard', () => {
  const script = `
import vm from 'node:vm';
await import(${JSON.stringify(e2eEntry)});
const key = Symbol.for('e2e.loadedVersion.v1');
const onGlobal = globalThis[key] !== undefined;
const inVm = vm.runInNewContext('process[Symbol.for("e2e.loadedVersion.v1")]?.version', { process });
console.log(JSON.stringify({ onGlobal, inVm }));`;
  const result = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' })) as {
    onGlobal: boolean;
    inVm: string;
  };
  expect(result).toEqual({ onGlobal: false, inVm: version });
});

it('surfaces INVALID_CONFIG through loadConfigModule, collect, and CLI exit code 2', async () => {
  const skewedRoot = install('skewed-e2e', '0.0.0-cli');
  const skewedEngine = pathToFileURL(path.join(skewedRoot, 'dist', 'engine', 'index.js')).href;
  const projectRoot = path.join(dir, 'project');
  mkdirSync(path.join(projectRoot, 'tests'), { recursive: true });

  const configPath = path.join(projectRoot, 'e2e.config.mjs');
  writeFileSync(configPath, `import ${JSON.stringify(skewedEngine)};\nexport default { targets: [] };\n`);
  await expect(loadConfigModule(configPath)).rejects.toMatchObject({
    code: 'INVALID_CONFIG',
    message: expect.stringContaining(`@e2e-dev/core 0.0.0-cli (${skewedRoot})`),
  });

  const cli = spawnSync(process.execPath, [cliBin, 'list', '--config', configPath], { encoding: 'utf8' });
  expect(cli.status).toBe(2);
  expect(`${cli.stdout}${cli.stderr}`).toContain('INVALID_CONFIG');

  writeFileSync(path.join(projectRoot, 'tests', 'good.e2e.mjs'), `import { test } from ${JSON.stringify(e2eEntry)};\ntest('passes', async () => {});\n`);
  writeFileSync(
    path.join(projectRoot, 'tests', 'cfgerr.e2e.mjs'),
    `import { secrets } from ${JSON.stringify(e2eEntry)};\nString(secrets.get('API'));\n`,
  );
  const config = resolveConfig(
    { targets: [{ name: 'local', engine: stubEngine('local') }], tests: ['tests/**/*.e2e.mjs'] },
    { projectRoot, env: {} as NodeJS.ProcessEnv },
  );
  const narrowed = await collect(config, ['tests/good.e2e.mjs']);
  expect(narrowed.files.map((file) => file.file)).toEqual(['tests/good.e2e.mjs']);
  expect(narrowed.uncollected.map((file) => file.file)).toEqual(['tests/cfgerr.e2e.mjs']);
  await expect(collect(config, ['tests/cfgerr.e2e.mjs'])).rejects.toMatchObject({
    code: 'COLLECTION_ERROR',
    message: expect.stringContaining('failed to collect tests/cfgerr.e2e.mjs'),
  });

  writeFileSync(path.join(projectRoot, 'tests', 'skewed.e2e.mjs'), `import ${JSON.stringify(skewedEngine)};\n`);
  await expect(collect(config, ['tests/good.e2e.mjs'])).rejects.toMatchObject({
    code: 'INVALID_CONFIG',
    message: expect.stringContaining(`@e2e-dev/core 0.0.0-cli (${skewedRoot})`),
  });
});

it('tells the user to upgrade when an installed @e2e-dev package predates this e2e', async () => {
  const projectRoot = path.join(dir, 'old-engine');
  const scope = path.join(projectRoot, 'node_modules', '@e2e-dev');
  const oldEngine = path.join(scope, 'web');
  mkdirSync(path.join(oldEngine, 'dist'), { recursive: true });
  mkdirSync(path.join(projectRoot, 'tests'));
  symlinkSync(coreRoot, path.join(scope, 'core'), 'junction');
  symlinkSync(e2eRoot, path.join(projectRoot, 'node_modules', 'e2e'), 'junction');
  writeFileSync(path.join(projectRoot, 'package.json'), JSON.stringify({ type: 'module', devDependencies: { 'e2e': '*', '@e2e-dev/web': '^0.17.2' } }));
  writeFileSync(path.join(projectRoot, 'package-lock.json'), '{}');
  writeFileSync(path.join(oldEngine, 'package.json'), JSON.stringify({ name: '@e2e-dev/web', version: '0.17.2', type: 'module', exports: './dist/index.js' }));
  writeFileSync(path.join(oldEngine, 'dist', 'index.js'), "import { removedHelper } from '@e2e-dev/core/engine';\nexport const web = removedHelper;\n");
  const advice = `@e2e-dev/web 0.17.2 does not match e2e ${version}; update them together: in the folder whose package.json lists both versions, run npm exec -- e2e upgrade ${version}; if a catalog or another package.json sets one, edit it there`;

  writeFileSync(path.join(projectRoot, 'e2e.config.mjs'), "import { web } from '@e2e-dev/web';\nexport default { targets: [{ name: 'web', engine: web() }] };\n");
  const cli = spawnSync(process.execPath, [cliBin, 'list'], { cwd: projectRoot, encoding: 'utf8' });
  const output = `${cli.stdout}${cli.stderr}`;
  expect(output).toContain('CONFIG_LOAD_FAILED');
  expect(output).toContain("does not provide an export named 'removedHelper'");
  expect(output).toContain(advice);
  expect(cli.status).toBe(2);

  writeFileSync(path.join(projectRoot, 'tests', 'old.e2e.mjs'), "import '@e2e-dev/web';\n");
  const config = resolveConfig(
    { targets: [{ name: 'local', engine: stubEngine('local') }], tests: ['tests/**/*.e2e.mjs'] },
    { projectRoot, env: {} as NodeJS.ProcessEnv },
  );
  await expect(collect(config, ['tests/old.e2e.mjs'])).rejects.toMatchObject({
    code: 'COLLECTION_ERROR',
    message: expect.stringContaining(advice),
  });
});
