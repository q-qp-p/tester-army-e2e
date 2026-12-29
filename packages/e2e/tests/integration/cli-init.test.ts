import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { getStaticTOMLValue, parseTOML } from 'toml-eslint-parser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dependencyRange } from '../../src/cli/init/versions.ts';
import { linkPackageModules, linkWorkspacePackages } from '../helpers/link-workspace.ts';

const loaderModule = '../../dist/config/load.js';
const { loadConfigModule } = await import(loaderModule) as typeof import('../../src/config/load.ts');
const resolveModule = '../../dist/config/resolve-run.js';
const { resolveConfig } = await import(resolveModule) as typeof import('../../src/config/resolve-run.ts');
const collectModule = '../../dist/collect/collect.js';
const { collect } = await import(collectModule) as typeof import('../../src/collect/collect.ts');
const scaffoldModule = '../../dist/cli/init/scaffold.js';
const { createScaffold } = await import(scaffoldModule) as typeof import('../../src/cli/init/scaffold.ts');
const gatewaysModule = '../../dist/cli/init/gateways.js';
const { GATEWAYS, parseGateways } = await import(gatewaysModule) as typeof import('../../src/cli/init/gateways.ts');

const execFileAsync = promisify(execFile);
const PACKAGE_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CLI = path.join(PACKAGE_ROOT, 'dist', 'cli', 'bin.js');
const CONFIG = "import { defineEngine } from 'e2e/engine';\nexport default { targets: [{ name: 'local', engine: defineEngine({ name: 'local', version: '1.0.0', platform: 'test', appIdentity: () => 'local', start: async () => ({ launch: async () => ({ dispose: async () => {} }), dispose: async () => {} }) }) }] };\n";
let dir: string;

function linkPackages(...names: readonly string[]): void {
  linkWorkspacePackages(dir, ...names);
}

function linkModules(...names: readonly string[]): void {
  linkPackageModules(dir, ...names);
}

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'e2e-init-integration-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const NPM_ENV = { ...process.env, npm_config_user_agent: 'npm/11.0.0 node/v24.0.0' };

describe('initializing standalone projects', () => {
  it('repairs an explicitly selected Claude skill copy when pnpm links the skill in .agents', async () => {
    vi.stubEnv('CI', '');
    vi.stubEnv('E2E_TELEMETRY_DISABLED', '1');
    const packageSkill = path.join(dir, 'node_modules/.pnpm/e2e@sample/node_modules/e2e/skills/e2e');
    const claudeSkill = path.join(dir, '.claude/skills/e2e');
    const agentsLink = path.join(dir, '.agents/skills/e2e');
    const note = path.join(claudeSkill, 'project-notes.md');
    const skillFile = path.join(claudeSkill, 'SKILL.md');
    mkdirSync(packageSkill, { recursive: true });
    mkdirSync(claudeSkill, { recursive: true });
    mkdirSync(path.dirname(agentsLink), { recursive: true });
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'fixture', private: true, packageManager: 'pnpm@12.18.0' }));
    writeFileSync(path.join(packageSkill, 'SKILL.md'), 'installed by pnpm');
    writeFileSync(note, 'project note');
    symlinkSync(packageSkill, agentsLink, 'junction');
    const originalLink = readlinkSync(agentsLink);

    await execFileAsync(process.execPath, [
      CLI, 'init', '--yes', '--gateway', 'none', '--skills', '.claude/skills', '--mcp', 'none', '--no-install',
    ], { cwd: dir });

    expect(readFileSync(note, 'utf8')).toBe('project note');
    expect(readlinkSync(agentsLink)).toBe(originalLink);
    expect(readFileSync(path.join(agentsLink, 'SKILL.md'), 'utf8')).toBe('installed by pnpm');
    expect(existsSync(skillFile), 'Claude SKILL.md was restored').toBe(true);
    expect(readFileSync(skillFile, 'utf8')).toMatch(/^---\nname: e2e\n/);
    expect(readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8')).toContain('.claude/skills/e2e/SKILL.md');
  });

  it.each([
    ['npm', NPM_ENV, {}, { command: 'npx', args: ['e2e', 'mcp'] }],
    ['pnpm', process.env, { devEngines: { packageManager: { name: 'pnpm', onFail: 'error' } } }, { command: 'pnpm', args: ['exec', 'e2e', 'mcp'] }],
  ] as const)('starts the installed MCP server from the generated Codex config with an empty npm cache offline: %s', async (manager, env, manifest, launch) => {
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'app', private: true, type: 'module', ...manifest }));
    if (manager === 'pnpm') writeFileSync(path.join(dir, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
    await execFileAsync(process.execPath, [CLI, 'init', '--yes', '--mcp', '.codex/config.toml', '--no-install'], { cwd: dir, env });
    linkPackages('e2e');
    const bin = path.join(dir, 'node_modules', '.bin');
    mkdirSync(bin);
    writeFileSync(
      path.join(bin, process.platform === 'win32' ? 'e2e.cmd' : 'e2e'),
      process.platform === 'win32'
        ? '@node "%~dp0..\\e2e\\dist\\cli\\bin.js" %*\r\n'
        : '#!/bin/sh\nexec node "$(dirname "$0")/../e2e/dist/cli/bin.js" "$@"\n',
      { mode: 0o755 },
    );
    const document = getStaticTOMLValue(parseTOML(readFileSync(path.join(dir, '.codex/config.toml'), 'utf8'))) as {
      mcp_servers: { e2e: { command: string; args: string[] } };
    };
    expect(document.mcp_servers.e2e).toEqual(launch);
    const client = new Client({ name: 'init-codex-test', version: '1.0.0' });
    const transport = new StdioClientTransport({
      ...document.mcp_servers.e2e, cwd: dir, stderr: 'pipe',
      env: { ...process.env, npm_config_offline: 'true', npm_config_cache: path.join(dir, 'npm-cache') },
    });
    try {
      await client.connect(transport);
      expect((await client.listTools()).tools.map((tool) => tool.name)).toContain('open_session');
    } finally {
      await client.close();
    }
  });

  it('preserves configured MCP server settings when reinitializing a project', async () => {
    const original = JSON.stringify({
      mcpServers: { e2e: { command: 'npx', args: ['e2e', 'mcp'], env: { APP_ENV: 'staging' }, timeout: 30_000 }, other: { command: 'other' } },
      clientSetting: true,
    }, null, 4) + '\n';
    writeFileSync(path.join(dir, '.mcp.json'), original);
    await execFileAsync(process.execPath, [CLI, 'init', '--yes'], { cwd: dir, env: NPM_ENV });
    expect(readFileSync(path.join(dir, '.mcp.json'), 'utf8')).toBe(original);
  });

  it('collects the generated example when bare imports also resolve against the tests directory', async () => {
    mkdirSync(path.join(dir, 'tests'));
    writeFileSync(path.join(dir, 'tests/tsconfig.json'), JSON.stringify({ compilerOptions: { paths: { '*': ['./*'] } } }));
    await execFileAsync(process.execPath, [CLI, 'init', '--yes', '--gateway', 'none', '--skills', 'none', '--mcp', 'none', '--no-install'], { cwd: dir });
    linkPackages('e2e', 'web');

    const { stdout } = await execFileAsync(process.execPath, [CLI, 'list'], { cwd: dir });
    expect(stdout).toContain('app opens');
  });

  it.each([undefined, 'http://localhost:4173'])(
    'loads the generated config and collects its example with APP_URL=%s',
    async (appUrl) => {
      vi.stubEnv('APP_URL', appUrl);
      await execFileAsync(process.execPath, [CLI, 'init', '--yes'], { cwd: dir });
      linkPackages('e2e', 'web');
      linkModules('ai');

      const raw = await loadConfigModule(path.join(dir, 'e2e.config.ts'));
      const config = resolveConfig(raw, { projectRoot: dir, env: {} });
      const collection = await collect(config);

      expect(config.targets).toMatchObject([{ name: 'web', platform: 'web', engine: { name: 'web' } }]);
      expect(readFileSync(path.join(dir, 'e2e.config.ts'), 'utf8')).toContain("model: gateway('openai/gpt-6-luna-fast'),");
      expect(config.agent.model).toMatchObject({ provider: 'gateway', id: 'openai/gpt-6-luna-fast' });
      expect(readFileSync(path.join(dir, 'e2e.config.ts'), 'utf8')).toContain("engine: web({ app: { url: process.env.APP_URL ?? 'http://localhost:3000' } })");
      expect(collection.tests.map((test) => ({ title: test.title, file: test.file }))).toEqual([
        { title: 'app opens', file: 'tests/example.e2e.ts' },
      ]);
    },
  );

  it('loads the Next.js scaffold with its app server() service', async () => {
    const app = { kind: 'app', framework: 'Next.js', docs: '/frameworks/nextjs', url: 'http://localhost:3100', dev: 'dev', production: { build: 'build', start: 'start' } } as const;
    const scaffold = createScaffold(['web'], undefined, { app, manager: 'pnpm' });
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module', devDependencies: scaffold.dependencies }));
    writeFileSync(path.join(dir, 'e2e.config.ts'), scaffold.config);
    linkPackages('e2e', 'web');

    const raw = await loadConfigModule(path.join(dir, 'e2e.config.ts'));
    const config = resolveConfig(raw, { projectRoot: dir, env: {} });

    expect(scaffold.needsAppUrl).toBe(false);
    expect(scaffold.config).toContain("engine: web({ app: { service: 'app' } })");
    expect(config.targets[0]!.engine.service).toBe('app');
    const service = config.services.find((entry) => entry.name === 'app');
    expect(service?.service.autoStart).toBe(false);
  });

  it('takes a fetched provider from a package of ours published after this release, and none that pins a package released with it', () => {
    const provider = { label: 'Acme', hint: 'uses E2E_API_KEY', comment: 'Acme serves the model id.', keys: ['E2E_API_KEY'], expression: 'acme({model})', defaultModel: 'acme-1' };
    const core = { ...provider, import: "import { acme } from '@e2e-dev/core';" };
    const fetched = parseGateways({
      providers: [
        { ...core, id: 'pinned', dependencies: { '@e2e-dev/core': '^9.0.0' }, since: '0.1.0' },
        { ...core, id: 'undated', dependencies: { '@e2e-dev/core': 'sibling' } },
        { ...core, id: 'released', dependencies: { '@e2e-dev/core': 'sibling' }, since: '0.1.0' },
        { ...provider, id: 'later', dependencies: { '@e2e-dev/gateway': '^1.0.0' }, import: "import { acme } from '@e2e-dev/gateway';" },
        { ...provider, id: 'later-and-pinned', dependencies: { '@e2e-dev/gateway': '^1.0.0', '@e2e-dev/core': 'sibling' }, import: "import { acme } from '@e2e-dev/gateway';" },
      ],
    }, true);
    const coreVersion = (JSON.parse(readFileSync(path.resolve(PACKAGE_ROOT, '..', 'core', 'package.json'), 'utf8')) as { version: string }).version;
    expect(fetched.map((gateway) => [gateway.id, gateway.dependencies])).toEqual([
      ['released', { '@e2e-dev/core': dependencyRange(coreVersion) }],
      ['later', { '@e2e-dev/gateway': '^1.0.0' }],
    ]);
  });

  it.each([
    { host: 'darwin', platform: 'ios' },
    { host: 'linux', platform: 'android' },
  ] as const)('loads the $platform device scaffold generated on $host without a simulator', async ({ host, platform }) => {
    vi.spyOn(os, 'platform').mockReturnValue(host);
    const scaffold = createScaffold(['mobile'], { gateway: GATEWAYS.find((gateway) => gateway.id === 'vercel')! });
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module', devDependencies: scaffold.dependencies }));
    writeFileSync(path.join(dir, 'e2e.config.ts'), scaffold.config);
    mkdirSync(path.join(dir, 'tests'));
    writeFileSync(path.join(dir, 'tests', 'e2e-fixtures.ts'), scaffold.fixture);
    for (const test of scaffold.tests) writeFileSync(path.join(dir, 'tests', `${test.name}.e2e.ts`), test.content);
    linkPackages('e2e', 'mobile');
    linkModules('ai');

    const raw = await loadConfigModule(path.join(dir, 'e2e.config.ts'));
    const config = resolveConfig(raw, { projectRoot: dir, env: {} });
    const collection = await collect(config);

    expect(scaffold.config).toContain(`app: { bundleId: '${platform === 'ios' ? 'Settings' : 'com.android.settings'}' }`);
    expect(config.targets[0]).not.toHaveProperty('app');
    expect(config.workers).toBe(1);
    expect(config.targets).toMatchObject([{ name: platform, platform, engine: { name: 'mobile' } }]);
    expect(collection.tests.map((test) => test.title)).toEqual(['Settings opens']);
    expect(scaffold.dependencies).toHaveProperty('@e2e-dev/mobile');
    expect(scaffold.dependencies).not.toHaveProperty('agent-device');
  });

  it('loads the web and mobile scaffold as two targets and runs only the web example on the web target', async () => {
    vi.spyOn(os, 'platform').mockReturnValue('darwin');
    const scaffold = createScaffold(['web', 'mobile'], undefined);
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module', devDependencies: scaffold.dependencies }));
    writeFileSync(path.join(dir, 'e2e.config.ts'), scaffold.config);
    mkdirSync(path.join(dir, 'tests'));
    writeFileSync(path.join(dir, 'tests', 'e2e-fixtures.ts'), scaffold.fixture);
    for (const test of scaffold.tests) writeFileSync(path.join(dir, 'tests', `${test.name}.e2e.ts`), test.content);
    linkPackages('e2e', 'web', 'mobile');

    const raw = await loadConfigModule(path.join(dir, 'e2e.config.ts'));
    const config = resolveConfig(raw, { projectRoot: dir, env: {} });
    const collection = await collect(config);
    expect(config.targets).toMatchObject([
      { name: 'web', platform: 'web', engine: { name: 'web' } },
      { name: 'ios', platform: 'ios', engine: { name: 'mobile' } },
    ]);
    expect(collection.tests.map((test) => ({ title: test.title, file: test.file })).toSorted((a, b) => a.file.localeCompare(b.file))).toEqual([
      { title: 'Settings opens', file: 'tests/mobile.e2e.ts' },
      { title: 'app opens', file: 'tests/web.e2e.ts' },
    ]);

    const server = createServer((_request, response) => response.end('<p>hello</p>'));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('expected TCP listener');
      const env: NodeJS.ProcessEnv = { ...process.env, APP_URL: `http://127.0.0.1:${address.port}` };
      const { stdout } = await execFileAsync(process.execPath, [CLI, 'run', '--target', 'web', '--no-cache'], { cwd: dir, env });
      expect(stdout).toContain('1 passed');
      expect(stdout).not.toContain('failed');
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it('runs the generated browser example against any page without a model key', async () => {
    await execFileAsync(process.execPath, [CLI, 'init', '--yes'], { cwd: dir });
    linkPackages('e2e', 'web');
    linkModules('ai');
    const server = createServer((_request, response) => response.end('<p>hello</p>'));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('expected TCP listener');
      const env: NodeJS.ProcessEnv = { ...process.env, APP_URL: `http://127.0.0.1:${address.port}` };
      delete env.AI_GATEWAY_API_KEY;
      const { stdout } = await execFileAsync(process.execPath, [CLI, 'run', '--workers', '1', '--no-cache'], { cwd: dir, env });
      expect(stdout).toContain('1 passed');
      const manifest = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
      const webVersion = (JSON.parse(readFileSync(path.resolve(PACKAGE_ROOT, '..', 'web', 'package.json'), 'utf8')) as { version: string }).version;
      expect(manifest.devDependencies['@e2e-dev/web']).toBe(dependencyRange(webVersion));
      const coreVersion = (JSON.parse(readFileSync(path.resolve(PACKAGE_ROOT, '..', 'core', 'package.json'), 'utf8')) as { version: string }).version;
      expect(manifest.devDependencies['@e2e-dev/core']).toBe(dependencyRange(coreVersion));
      const recorded = JSON.parse(readFileSync(path.join(PACKAGE_ROOT, 'dist', 'cli', 'init', 'sibling-versions.json'), 'utf8')) as Record<string, string>;
      expect(Object.keys(recorded).toSorted()).toEqual(['@e2e-dev/acp', '@e2e-dev/core', '@e2e-dev/desktop', '@e2e-dev/electron', '@e2e-dev/mobile', '@e2e-dev/mobile-experimental', '@e2e-dev/web']);
      expect(manifest.devDependencies).not.toHaveProperty('playwright');
      expect(manifest.devDependencies.ai).toBe('^7.0.0');
      expect(manifest.scripts).toEqual({ 'test:e2e': 'e2e run' });
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it.each([undefined, '{}', '{"type":"commonjs"}'])(
    'loads a .ts config and collects .ts tests with their helpers when package.json is %s, and runs them under commonjs',
    async (manifest) => {
      if (manifest !== undefined) writeFileSync(path.join(dir, 'package.json'), manifest);
      writeFileSync(path.join(dir, 'e2e.config.ts'), CONFIG);
      mkdirSync(path.join(dir, 'tests'));
      writeFileSync(path.join(dir, 'tests/helper.ts'), 'export const answer = (): number => 42;\n');
      writeFileSync(
        path.join(dir, 'tests/example.e2e.ts'),
        "import { expect, test } from 'e2e';\nimport { answer } from './helper.ts';\n\ntest('helpers load as ES modules', () => {\n  expect(answer()).toBe(42);\n});\n",
      );
      linkPackages('e2e');

      const raw = await loadConfigModule(path.join(dir, 'e2e.config.ts'));
      const config = resolveConfig(raw, { projectRoot: dir, env: {} });
      const collection = await collect(config);
      expect(collection.tests.map((test) => test.title)).toEqual(['helpers load as ES modules']);
      if (manifest !== '{"type":"commonjs"}') return;

      const { stdout } = await execFileAsync(process.execPath, [CLI, 'run', '--workers', '1', '--no-cache'], { cwd: dir });
      expect(stdout).toContain('1 passed');
    },
  );

  it('collects .ts tests from a CommonJS-scoped tests directory next to an .mts config', async () => {
    writeFileSync(path.join(dir, 'package.json'), '{"type":"commonjs"}');
    writeFileSync(path.join(dir, 'e2e.config.mts'), CONFIG);
    const testsDir = path.join(dir, 'tests');
    mkdirSync(testsDir);
    writeFileSync(path.join(testsDir, 'package.json'), '{"type":"commonjs"}');
    writeFileSync(path.join(testsDir, 'example.e2e.ts'), "import { test } from 'e2e';\n\ntest('registers', () => {});\n");
    linkPackages('e2e');

    const raw = await loadConfigModule(path.join(dir, 'e2e.config.mts'));
    const config = resolveConfig(raw, { projectRoot: dir, env: {} });
    const collection = await collect(config);
    expect(collection.tests.map((test) => test.title)).toEqual(['registers']);
  });

  it('runs tests that import and require a typeless workspace package exporting TypeScript source', async () => {
    writeFileSync(path.join(dir, 'package.json'), '{}');
    writeFileSync(path.join(dir, 'e2e.config.ts'), CONFIG);
    const core = path.join(dir, 'packages', 'core');
    mkdirSync(path.join(core, 'src', 'shared'), { recursive: true });
    writeFileSync(
      path.join(core, 'package.json'),
      JSON.stringify({ name: '@scope/core', exports: { './shared/*': './src/shared/*.ts' }, imports: { '#shared/*': './src/shared/*.ts' } }),
    );
    writeFileSync(path.join(core, 'src', 'shared', 'pad.ts'), "export const pad = (n: number): string => String(n).padStart(2, '0');\n");
    writeFileSync(
      path.join(core, 'src', 'shared', 'months.ts'),
      "import { pad } from '#shared/pad';\n\nexport const month = (date: Date): string => `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}`;\n",
    );
    mkdirSync(path.join(dir, 'node_modules', '@scope'), { recursive: true });
    symlinkSync(core, path.join(dir, 'node_modules', '@scope', 'core'), 'junction');
    mkdirSync(path.join(dir, 'tests'));
    writeFileSync(path.join(dir, 'tests', 'required.cjs'), "module.exports = require('@scope/core/shared/months');\n");
    writeFileSync(
      path.join(dir, 'tests', 'example.e2e.ts'),
      "import { expect, test } from 'e2e';\nimport { month } from '@scope/core/shared/months';\nimport required from './required.cjs';\n\ntest('workspace TypeScript loads', () => {\n  const date = new Date(Date.UTC(2026, 8, 1));\n  expect(month(date)).toBe('2026-09');\n  expect(required.month(date)).toBe('2026-09');\n});\n",
    );
    linkPackages('e2e');

    const { stdout } = await execFileAsync(process.execPath, [CLI, 'run', '--workers', '1', '--no-cache'], { cwd: dir });
    expect(stdout).toContain('1 passed');
  });

  it('tells a project that skipped npm install to run it, naming its package manager', async () => {
    await execFileAsync(process.execPath, [CLI, 'init', '--yes'], { cwd: dir });
    writeFileSync(path.join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
    await expect(execFileAsync(process.execPath, [CLI, 'run'], { cwd: dir })).rejects.toMatchObject({
      code: 2,
      stdout: expect.stringMatching(
        /Cannot find package 'e2e' imported from [\s\S]*?e2e is declared in \S+package\.json but is not installed: run pnpm install/,
      ),
    });
    linkPackages('e2e', 'core');
    await expect(execFileAsync(process.execPath, [CLI, 'run'], { cwd: dir })).rejects.toMatchObject({
      code: 2,
      stdout: expect.stringMatching(
        /Cannot find package '@e2e-dev\/web' imported from [\s\S]*?@e2e-dev\/web is declared in \S+package\.json but is not installed: run pnpm install/,
      ),
    });
  });

  it('names the missing config, the init command, and any look-alike file', async () => {
    await expect(execFileAsync(process.execPath, [CLI, 'run'], { cwd: dir })).rejects.toMatchObject({
      code: 2,
      stdout: expect.stringMatching(
        /CONFIG_NOT_FOUND[\s\S]*no e2e\.config\.ts, e2e\.config\.mts, e2e\.config\.js, or e2e\.config\.mjs found in .* or its parent directories; run e2e init to create one, or pass --config <path>/,
      ),
    });
    writeFileSync(path.join(dir, 'e2e.config.cjs'), CONFIG);
    await expect(execFileAsync(process.execPath, [CLI, 'run'], { cwd: dir })).rejects.toMatchObject({
      code: 2,
      stdout: expect.stringContaining(
        'found e2e.config.cjs, but only e2e.config.ts, e2e.config.mts, e2e.config.js, or e2e.config.mjs is loaded: rename it and keep it an ES module',
      ),
    });
  });

  it.each(['e2e.config.js', 'e2e.config.mjs'])('discovers a JavaScript %s and runs JavaScript tests', async (config) => {
    writeFileSync(path.join(dir, 'package.json'), '{}');
    writeFileSync(
      path.join(dir, config),
      "import { defineEngine } from 'e2e/engine';\n/** @type {import('e2e').E2EConfig} */\nexport default { tests: 'tests/**/*.e2e.js', targets: [{ name: 'local', engine: defineEngine({ name: 'local', version: '1.0.0', platform: 'test', appIdentity: () => 'local', start: async () => ({ launch: async () => ({ dispose: async () => {} }), dispose: async () => {} }) }) }] };\n",
    );
    mkdirSync(path.join(dir, 'tests'));
    writeFileSync(path.join(dir, 'tests', 'example.e2e.js'), "import { expect, test } from 'e2e';\n\ntest('plain JavaScript', () => {\n  expect(1 + 1).toBe(2);\n});\n");
    linkPackages('e2e');

    const { stdout } = await execFileAsync(process.execPath, [CLI, 'run', '--workers', '1', '--no-cache'], { cwd: dir });
    expect(stdout).toContain('1 passed');
  });

  it('names look-alike test files when the globs match nothing', async () => {
    await execFileAsync(process.execPath, [CLI, 'init', '--yes'], { cwd: dir });
    linkPackages('e2e', 'web');
    linkModules('ai');
    writeFileSync(path.join(dir, 'tests', 'login.test.ts'), 'export {};\n');
    rmSync(path.join(dir, 'tests', 'example.e2e.ts'));
    await expect(execFileAsync(process.execPath, [CLI, 'run'], { cwd: dir })).rejects.toMatchObject({
      code: 2,
      stdout: expect.stringMatching(
        /no test file matched "tests\/\*\*\/\*\.e2e\.ts" under \S+; found tests\/login\.test\.ts, which the pattern does not match: rename to \*\.e2e\.ts/,
      ),
    });
  });

  it('scaffolds into an empty subdirectory of a workspace package under npx and npm exec without touching the parent package', async () => {
    const parentManifest = `${JSON.stringify({ name: 'rn-tester', private: true }, null, 2)}\n`;
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'workspace-root', private: true, workspaces: ['packages/*'] }));
    const pkgDir = path.join(dir, 'packages', 'rn-tester');
    const subDir = path.join(pkgDir, 'e2e');
    mkdirSync(subDir, { recursive: true });
    writeFileSync(path.join(pkgDir, 'package.json'), parentManifest);

    linkPackages('e2e');
    const binDir = path.join(dir, 'node_modules', '.bin');
    mkdirSync(binDir, { recursive: true });
    writeFileSync(
      path.join(binDir, process.platform === 'win32' ? 'e2e.cmd' : 'e2e'),
      process.platform === 'win32'
        ? `@"${process.execPath}" "${CLI}" %*\r\n`
        : `#!/bin/sh\nexec "${process.execPath}" "${CLI}" "$@"\n`,
      { mode: 0o755 },
    );

    const execEnv: NodeJS.ProcessEnv = {
      ...process.env,
      E2E_TELEMETRY_DISABLED: '1',
      npm_config_offline: 'true',
      npm_config_cache: path.join(dir, 'npm-cache'),
    };
    const execOptions = { cwd: subDir, env: execEnv, shell: process.platform === 'win32' };

    await execFileAsync(
      'npm',
      ['exec', '--no', '--', 'e2e', 'init', 'nested', '--yes', '--gateway', 'none', '--skills', 'none', '--mcp', 'none', '--no-install'],
      execOptions,
    );
    expect(existsSync(path.join(subDir, 'nested', 'e2e.config.ts'))).toBe(true);
    expect(existsSync(path.join(pkgDir, 'nested'))).toBe(false);
    expect(readFileSync(path.join(pkgDir, 'package.json'), 'utf8')).toBe(parentManifest);

    rmSync(path.join(subDir, 'nested'), { recursive: true, force: true });
    await execFileAsync(
      'npx',
      ['--no-install', 'e2e', 'init', '--yes', '--gateway', 'none', '--skills', '.agents/skills', '--mcp', 'none', '--no-install'],
      execOptions,
    );
    expect(existsSync(path.join(subDir, 'e2e.config.ts'))).toBe(true);
    expect(existsSync(path.join(subDir, 'package.json'))).toBe(true);
    expect(existsSync(path.join(subDir, 'tests', 'example.e2e.ts'))).toBe(true);
    expect(existsSync(path.join(subDir, '.agents', 'skills', 'e2e', 'SKILL.md'))).toBe(true);
    expect(existsSync(path.join(pkgDir, 'e2e.config.ts'))).toBe(false);
    expect(existsSync(path.join(pkgDir, 'tests'))).toBe(false);
    expect(existsSync(path.join(pkgDir, '.agents'))).toBe(false);
    expect(readFileSync(path.join(pkgDir, 'package.json'), 'utf8')).toBe(parentManifest);
  });

  it('ignores inherited INIT_CWD when invoked as an npm run script rather than npx/npm exec', async () => {
    const pkgDir = path.join(dir, 'pkg');
    const subDir = path.join(pkgDir, 'e2e');
    mkdirSync(subDir, { recursive: true });
    await execFileAsync(
      process.execPath,
      [CLI, 'init', '--yes', '--gateway', 'none', '--skills', 'none', '--mcp', 'none', '--no-install'],
      {
        cwd: pkgDir,
        env: {
          ...NPM_ENV,
          E2E_TELEMETRY_DISABLED: '1',
          INIT_CWD: subDir,
          npm_command: 'run-script',
          npm_lifecycle_event: 'init',
        },
      },
    );
    expect(existsSync(path.join(pkgDir, 'e2e.config.ts'))).toBe(true);
    expect(existsSync(path.join(subDir, 'e2e.config.ts'))).toBe(false);
  });

});
