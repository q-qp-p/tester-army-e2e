import { stripVTControlCharacters } from 'node:util';
import { supportsFileSymlinks } from '../helpers/symlinks.ts';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as clack from '@clack/prompts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { init } from '../../src/cli/init.ts';
import { planSkillInstall } from '../../src/cli/init/agent-skill.ts';
import { dependencyRange } from '../../src/cli/init/versions.ts';
import { readSkillFiles } from '../../src/cli/skill.ts';

const CORE_ENGINE = import.meta.resolve('@e2e-dev/core/engine');

const WEB_ENGINE = `import { defineEngine } from ${JSON.stringify(CORE_ENGINE)};\nconst engine = defineEngine({ name: 'stub', version: '1.0.0', platform: 'web', appIdentity: () => 'stub', start: async () => ({ launch: async () => ({ dispose: async () => undefined }), dispose: async () => undefined }) });\n`;

const WEB_SERVER = `${WEB_ENGINE}import { server } from ${JSON.stringify(new URL('../../dist/config/server.js', import.meta.url).href)};\n`;

vi.mock('@clack/prompts', { spy: true });
vi.mock('../../src/cli/skill.ts', { spy: true });
vi.mock('node:child_process', () => ({ spawnSync: vi.fn() }));

const RUNNER_VERSION = (JSON.parse(readFileSync(path.resolve(import.meta.dirname, '../../package.json'), 'utf8')) as { version: string }).version;
const RUNNER_RANGE = dependencyRange(RUNNER_VERSION);

let dir: string;
let stdoutSpy: ReturnType<typeof vi.spyOn>;
let answers: Record<'engines' | 'skills' | 'mcp', string[] | typeof clack.CANCEL_SYMBOL>;

const symlinks = supportsFileSymlinks('e2e-init-symlink-');

function output(): string {
  return stdoutSpy.mock.calls.map((call: readonly unknown[]) => String(call[0])).join('');
}

function stubPackage(name: string, source: string): void {
  const root = path.join(dir, 'node_modules', ...name.split('/'));
  mkdirSync(root, { recursive: true });
  writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name, type: 'module', exports: './index.js' }));
  writeFileSync(path.join(root, 'index.js'), source);
}

function read(file: string): string {
  return readFileSync(path.join(dir, file), 'utf8');
}

function writeCopy(location: string, content?: string): void {
  for (const file of readSkillFiles()) {
    const absolute = path.join(dir, location, 'e2e', file.relative);
    mkdirSync(path.dirname(absolute), { recursive: true });
    writeFileSync(absolute, content ?? file.content);
  }
}

function spawnResult(status: number | null): ReturnType<typeof spawnSync> {
  return { pid: 1, output: [], stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), status, signal: null };
}

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'e2e-init-'));
  stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.stubEnv('npm_config_user_agent', 'npm/11.0.0');
  vi.mocked(clack.select).mockReset().mockResolvedValue('none');
  vi.mocked(clack.text).mockReset().mockResolvedValue('http://127.0.0.1:11434/v1');
  vi.mocked(clack.confirm).mockReset().mockResolvedValue(false);
  answers = { engines: ['web'], skills: ['.agents/skills', '.claude/skills'], mcp: ['.mcp.json', '.cursor/mcp.json', '.codex/config.toml'] };
  vi.mocked(clack.multiselect)
    .mockReset()
    .mockImplementation(async (prompt) => {
      const message = prompt.message;
      if (message.includes('MCP')) return answers.mcp;
      if (message.includes('Which engines')) return answers.engines;
      return answers.skills;
    });
  vi.mocked(clack.isCancel).mockImplementation((value) => typeof value === 'symbol');
  vi.mocked(spawnSync).mockReset().mockReturnValue(spawnResult(0));
  vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new Error('offline'))));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

describe('e2e init', () => {
  it('adds the runner, Playwright, and AI with --yes and does not install or prompt', async () => {
    expect((await init(dir, { yes: true })).exitCode).toBe(0);
    expect(JSON.parse(read('package.json'))).toEqual({
      private: true,
      type: 'module',
      devDependencies: { 'e2e': RUNNER_RANGE, '@e2e-dev/web': '0.x', '@e2e-dev/core': '0.x', ai: '^7.0.0', zod: '^4.1.8' },
      scripts: { 'test:e2e': 'e2e run' },
    });
    expect(read('e2e.config.ts')).toContain('agents: {\n    default: {\n      model: ');
    expect(read('e2e.config.ts')).not.toContain('e2e/agent');
    expect(read('e2e.config.ts')).toContain("import { gateway } from 'ai';");
    expect(read('e2e.config.ts')).toContain("model: gateway('openai/gpt-6-luna-fast'),");
    expect(read('e2e.config.ts')).toContain('// The Vercel AI Gateway serves the model id and reads AI_GATEWAY_API_KEY, or the OIDC token of a linked Vercel project.');
    expect(read('tests/example.e2e.ts')).toContain('// Adapt and uncomment this example to use Vercel AI Gateway.');
    expect(read('tests/example.e2e.ts')).toContain("//   await agent.act('open the settings page');");
    expect(read('tests/example.e2e.ts')).toContain("//   await expect(screen.getByRole('heading', 'Settings')).toBeVisible();");
    expect(read('e2e.config.ts')).toContain("engine: web({ app: { url: process.env.APP_URL ?? 'http://localhost:3000' } }),");
    expect(read('e2e.config.ts')).toContain("// services: { app: server({ executable: 'npm', args: ['run', 'dev'], port: 3000 }) }\n    // and open it with web({ app: { service: 'app' } }).");
    expect(read('e2e.config.ts')).toContain("import { defineConfig } from 'e2e';");
    expect(read('e2e.config.ts')).toContain('export default defineConfig({');
    expect(read('tests/e2e-fixtures.ts')).toBe(`import { createTest } from 'e2e';
import config from '../e2e.config.js';

export const test = createTest(config);
export const { describe, beforeEach, afterEach, beforeAll, afterAll } = test;
`);
    expect(read('tests/example.e2e.ts')).toContain("import { expect } from 'e2e';");
    expect(read('tests/example.e2e.ts')).toContain("import { test } from './e2e-fixtures.js';");
    expect(read('tests/example.e2e.ts')).toContain("test('app opens'");
    expect(read('tests/example.e2e.ts')).toContain("await screen.navigate('/');");
    expect(read('tests/example.e2e.ts')).toContain("await expect(screen.locator('body')).toBeVisible();");
    expect(read('tests/example.e2e.ts')).toContain('// test(');
    expect(read('tests/example.e2e.ts')).not.toContain('fetch(');
    expect(JSON.parse(read('.mcp.json'))).toEqual({ mcpServers: { e2e: { command: 'npx', args: ['e2e', 'mcp'] } } });
    expect(JSON.parse(read('.cursor/mcp.json'))).toEqual({ mcpServers: { e2e: { command: 'npx', args: ['e2e', 'mcp'] } } });
    expect(read('.codex/config.toml')).toContain('[mcp_servers.e2e]');
    expect(read('.codex/config.toml')).toContain('command = "npx"');
    expect(output()).toContain('trusted projects');
    expect(read('.gitignore')).toContain('node_modules/');
    expect(read('.gitignore')).toContain('.e2e/junit.xml');
    expect(read('.gitignore')).toContain('.e2e/summary.md');
    expect(read('.gitignore')).toContain('.e2e/cache/');
    expect(output()).toContain('.e2e/cache/ is ignored; committing agent.act replays is opt-in, see https://e2e.com/docs/cache#commit-the-replay-cache');
    expect(read('.agents/skills/e2e/SKILL.md')).toMatch(/^---\nname: e2e\n/);
    expect(read('.claude/skills/e2e/SKILL.md')).toContain('node_modules/e2e/docs/');
    expect(clack.confirm).not.toHaveBeenCalled();
    expect(clack.select).not.toHaveBeenCalled();
    expect(clack.multiselect).not.toHaveBeenCalled();
    expect(spawnSync).not.toHaveBeenCalled();
    expect(output()).toContain('Add scripts: test:e2e (e2e run)');
    expect(output()).toContain('No tsconfig.json');
    expect(output()).toContain('Next: npm install, then APP_URL=http://localhost:3000 npm run test:e2e');
    expect(output()).not.toContain('Star e2e on GitHub');
  });

  it('registers the MCP server through bunx in a Bun project', async () => {
    writeFileSync(path.join(dir, 'bun.lock'), '');
    expect((await init(dir, { yes: true })).exitCode).toBe(0);
    expect(JSON.parse(read('.mcp.json'))).toEqual({ mcpServers: { e2e: { command: 'bunx', args: ['e2e', 'mcp'] } } });
    expect(read('.codex/config.toml')).toContain('command = "bunx"');
  });

  it.each([
    ['Yarn 4', 'yarn/4.19.0 npm/? node/v24.0.0 darwin arm64', ['exec', 'e2e', 'mcp']],
    ['Yarn 1', 'yarn/1.22.22 npm/? node/v24.0.0 darwin arm64', ['--silent', 'exec', '--', 'e2e', 'mcp']],
  ] as const)('registers the MCP server for the %s that started init in a project with nothing installed yet', async (_name, agent, args) => {
    vi.stubEnv('npm_config_user_agent', agent);
    expect((await init(dir, { yes: true })).exitCode).toBe(0);
    expect(JSON.parse(read('.mcp.json'))).toEqual({ mcpServers: { e2e: { command: 'yarn', args } } });
  });

  it('registers the MCP server of a Yarn 2 or later workspace member by the flavor of its workspace root', async () => {
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ private: true, workspaces: ['apps/*'] }));
    writeFileSync(path.join(dir, 'yarn.lock'), '__metadata:\n  version: 8\n');
    const project = path.join(dir, 'apps', 'web');
    mkdirSync(project, { recursive: true });
    writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'web', type: 'module' }));
    expect((await init(project, { yes: true })).exitCode).toBe(0);
    expect(JSON.parse(read('apps/web/.mcp.json'))).toEqual({ mcpServers: { e2e: { command: 'yarn', args: ['exec', 'e2e', 'mcp'] } } });
  });

  it('installs with --immutable in the pipeline of a project only its lockfile marks as Yarn 2 or later', async () => {
    writeFileSync(path.join(dir, 'yarn.lock'), '__metadata:\n  version: 8\n');
    expect((await init(dir, { yes: true, ci: 'github-actions' })).exitCode).toBe(0);
    expect(read('.github/workflows/e2e.yml')).toContain('yarn install --immutable');
    expect(read('.github/workflows/e2e.yml')).not.toContain('--frozen-lockfile');
  });

  it('hands back what --yes chose, then that a second run had nothing to do', async () => {
    expect(await init(dir, { yes: true })).toEqual({
      exitCode: 0,
      ready: false,
      result: 'scaffolded',
      yes: true,
      example: null,
      existingConfig: false,
      engine: 'web',
      gateway: 'vercel',
      skill: true,
      mcp: true,
      ci: 'none',
      install: false,
    });
    expect(await init(dir, { yes: true })).toMatchObject({
      exitCode: 0,
      result: 'already-initialized',
      existingConfig: true,
      engine: null,
      gateway: null,
    });
  });

  it('hands back the prompted choices, a cancellation with what was chosen so far, and a failed install', async () => {
    const cancel: typeof clack.CANCEL_SYMBOL = clack.CANCEL_SYMBOL;
    answers.engines = ['mobile'];
    vi.mocked(clack.select).mockResolvedValueOnce('none');
    answers.skills = ['.agents/skills'];
    answers.mcp = cancel;
    expect(await init(dir)).toEqual({
      exitCode: 0,
      ready: false,
      result: 'cancelled',
      yes: false,
      example: null,
      existingConfig: false,
      engine: 'mobile',
      gateway: 'none',
      skill: true,
      mcp: false,
      ci: null,
      install: false,
    });

    answers.engines = ['web'];
    answers.mcp = ['.mcp.json'];
    vi.mocked(clack.select).mockResolvedValueOnce('openrouter');
    vi.mocked(clack.confirm).mockResolvedValueOnce(true).mockResolvedValueOnce(true);
    vi.mocked(spawnSync).mockReturnValueOnce(spawnResult(1));
    expect(await init(dir)).toMatchObject({ exitCode: 2, result: 'install-failed', engine: 'web', gateway: 'openrouter', install: true });

    rmSync(path.join(dir, 'e2e.config.ts'));
    rmSync(path.join(dir, 'tests', 'e2e-fixtures.ts'));
    answers.engines = ['mobile', 'web'];
    vi.mocked(clack.select).mockResolvedValueOnce('none');
    vi.mocked(clack.confirm).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await init(dir)).toMatchObject({ exitCode: 0, result: 'scaffolded', engine: 'web,mobile' });
  });

  it.each([
    { engine: 'web', ai: true },
    { engine: 'mobile', ai: true },
    { engine: 'electron', ai: false },
    { engine: 'electron', ai: true },
    { engine: 'desktop', ai: true },
  ] as const)('matches imports and dependencies to engine=$engine, ai=$ai', async ({ engine, ai }) => {
    answers.engines = [engine];
    vi.mocked(clack.select).mockResolvedValueOnce(ai ? 'openrouter' : 'none');
    vi.mocked(clack.confirm).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await init(dir);
    const manifest = JSON.parse(read('package.json'));
    const device = engine === 'mobile';
    expect(Object.keys(manifest.devDependencies)).toEqual([
      'e2e',
      ...(engine === 'web' ? ['@e2e-dev/web'] : []),
      ...(device ? ['@e2e-dev/mobile'] : []),
      ...(engine === 'electron' ? ['@e2e-dev/electron'] : []),
      ...(engine === 'desktop' ? ['@e2e-dev/desktop'] : []),
      '@e2e-dev/core',
      ...(ai ? ['ai', 'zod', '@openrouter/ai-sdk-provider'] : []),
    ]);
    expect(manifest.devDependencies.ai).toBe(ai ? '^7.0.0' : undefined);
    expect(manifest.devDependencies.zod).toBe(ai ? '^4.1.8' : undefined);
    expect(manifest.devDependencies['@openrouter/ai-sdk-provider']).toBe(ai ? '^3.0.0' : undefined);
    expect(read('e2e.config.ts').includes('agents: {')).toBe(ai);
    expect(read('e2e.config.ts').includes("import { openrouter } from '@openrouter/ai-sdk-provider';")).toBe(ai);
    expect(read('e2e.config.ts').includes("model: openrouter('openai/gpt-6-luna'),")).toBe(ai);
    expect(read('e2e.config.ts').includes('// OpenRouter serves the model id and reads OPENROUTER_API_KEY.')).toBe(ai);
    expect(clack.text).not.toHaveBeenCalled();
    expect(read('e2e.config.ts').includes('@e2e-dev/web')).toBe(engine === 'web');
    expect(read('e2e.config.ts').includes('@e2e-dev/mobile')).toBe(device);
    expect(read('e2e.config.ts').includes("engine: electron({ app: { appPath: '.' } })")).toBe(engine === 'electron');
    expect(read('tests/example.e2e.ts').includes('expect((await context.screens()).length).toBeGreaterThan(0);')).toBe(engine === 'electron');
    expect(read('tests/example.e2e.ts')).not.toContain('windows()');
    const example = read('tests/example.e2e.ts');
    expect(example.includes('uncomment this example to use OpenRouter')).toBe(ai);
    expect(example.includes('agent.act(')).toBe(ai);
    const electronExample = [
      "// test('the agent opens settings', async ({ agent, app, screen }) => {",
      "//   await expect(screen.getByRole('heading', 'Settings')).toBeVisible();",
    ];
    expect(electronExample.every((line) => example.includes(line))).toBe(ai && engine === 'electron');
    expect(read('e2e.config.ts').includes("{ name: 'macos', engine: desktop({ app: { bundleId: 'com.apple.calculator' } }) }")).toBe(engine === 'desktop');
    expect(read('tests/e2e-fixtures.ts')).toContain('export const test = createTest(config);');
    expect(read('tests/example.e2e.ts')).toContain("import { expect } from 'e2e';");
    expect(read('tests/example.e2e.ts')).toContain("import { test } from './e2e-fixtures.js';");
    expect(read('tests/example.e2e.ts').includes('@e2e-dev/')).toBe(false);
    expect(read('tests/example.e2e.ts').includes("await expect(screen.getByRole('button', '7')).toBeVisible();")).toBe(engine === 'desktop');
    expect(read('tests/example.e2e.ts').includes("// test('the agent adds two numbers', async ({ agent, app }) => {")).toBe(engine === 'desktop');
    expect(read('e2e.config.ts').includes('APP_URL')).toBe(engine === 'web');
    expect(output()).toContain(`Next: npm install, then ${engine === 'web' ? 'APP_URL=http://localhost:3000 ' : ''}npm run test:e2e`);
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it.each([
    { host: 'darwin', platform: 'ios', app: 'Settings', label: 'General' },
    { host: 'linux', platform: 'android', app: 'com.android.settings', label: 'Network & internet' },
  ] as const)('defaults agent-device to $platform on $host', async ({ host, platform, app, label }) => {
    vi.spyOn(os, 'platform').mockReturnValue(host);
    answers.engines = ['mobile'];
    vi.mocked(clack.select).mockResolvedValueOnce('none');
    vi.mocked(clack.confirm).mockResolvedValueOnce(true).mockResolvedValueOnce(false);

    expect((await init(dir, { ci: 'none' })).exitCode).toBe(0);
    expect(clack.select).toHaveBeenCalledTimes(1);
    expect(clack.multiselect).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining('Which engines?'),
      initialValues: ['web'],
      required: true,
      options: [
        expect.objectContaining({ value: 'web', label: 'Web', hint: 'Chromium, Firefox, WebKit' }),
        expect.objectContaining({ value: 'mobile', label: 'Mobile', hint: 'iOS, Android' }),
        expect.objectContaining({ value: 'electron', label: 'Electron', hint: 'macOS, Windows, Linux' }),
        expect.objectContaining({ value: 'desktop', label: 'Desktop', hint: 'macOS' }),
      ],
    }));
    expect(read('e2e.config.ts')).toContain(`engine: mobile({ platform: '${platform}', app: { bundleId: '${app}' } })`);
    expect(read('tests/example.e2e.ts')).toContain(label);
  });

  it('says a desktop target does not run off macOS, and says nothing on a Mac', async () => {
    vi.spyOn(os, 'platform').mockReturnValue('linux');
    expect(await init(dir, { yes: true, engines: ['web', 'desktop'] })).toMatchObject({ exitCode: 0, engine: 'web,desktop' });
    expect(output()).toContain('Desktop does not run on this operating system: pick the other targets here with --target');
    expect(read('e2e.config.ts')).toContain("engine: desktop({ app: { bundleId: 'com.apple.calculator' } })");

    vi.spyOn(os, 'platform').mockReturnValue('darwin');
    const mac = mkdtempSync(path.join(os.tmpdir(), 'e2e-init-desktop-mac-'));
    try {
      await init(mac, { yes: true, engines: ['desktop'] });
      expect(output().match(/does not run on this operating system/g)).toHaveLength(1);
    } finally {
      rmSync(mac, { recursive: true, force: true });
    }
  });

  it('writes one target and one example file per engine when both are selected', async () => {
    vi.spyOn(os, 'platform').mockReturnValue('darwin');
    answers.engines = ['web', 'mobile'];
    vi.mocked(clack.select).mockResolvedValueOnce('vercel');
    vi.mocked(clack.confirm).mockResolvedValueOnce(true).mockResolvedValueOnce(false);

    expect(await init(dir)).toMatchObject({ exitCode: 0, engine: 'web,mobile' });
    expect(Object.keys(JSON.parse(read('package.json')).devDependencies)).toEqual(['e2e', '@e2e-dev/web', '@e2e-dev/mobile', '@e2e-dev/core', 'ai', 'zod']);
    expect(read('e2e.config.ts')).toContain("import { web } from '@e2e-dev/web';\nimport { mobile } from '@e2e-dev/mobile';\n");
    expect(read('e2e.config.ts')).toContain(`  targets: [
    {
      engine: web({ app: { url: process.env.APP_URL ?? 'http://localhost:3000' } }),
      // Or let the runner start the dev server: declare
      // services: { app: server({ executable: 'npm', args: ['run', 'dev'], port: 3000 }) }
      // and open it with web({ app: { service: 'app' } }).
    },
    // Replace Settings with your app's bundle id.
    { name: 'ios', engine: mobile({ platform: 'ios', app: { bundleId: 'Settings' } }) },
  ],
  workers: 1,
}`);
    expect(existsSync(path.join(dir, 'tests/example.e2e.ts'))).toBe(false);
    expect(read('tests/web.e2e.ts')).toContain("test('app opens', { platforms: ['web'] }, async ({ screen }) => {");
    expect(read('tests/web.e2e.ts')).toContain("// test('the agent opens settings', { platforms: ['web'] }, async ({ agent, screen }) => {");
    expect(read('tests/mobile.e2e.ts')).toContain("test('Settings opens', { platforms: ['ios'] }, async ({ app, screen }) => {");
    expect(read('tests/mobile.e2e.ts')).toContain("// test('the agent opens General', { platforms: ['ios'] }, async ({ agent, app, screen }) => {");
    expect(output()).toContain('  - Create tests/web.e2e.ts\n');
    expect(output()).toContain('  - Create tests/mobile.e2e.ts\n');
    expect(output()).toContain('Next: npm install, then APP_URL=http://localhost:3000 npm run test:e2e');
  });

  it('offers every gateway and none, and asks an OpenAI-compatible endpoint for its URL', async () => {
    answers.engines = ['web'];
    vi.mocked(clack.select).mockResolvedValueOnce('openai-compatible');
    vi.mocked(clack.text).mockResolvedValueOnce(' http://127.0.0.1:11434/v1 ');
    vi.mocked(clack.confirm).mockResolvedValueOnce(true).mockResolvedValueOnce(false);

    expect((await init(dir, { ci: 'none' })).exitCode).toBe(0);
    expect(clack.select).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      message: expect.stringContaining('Which model for agent steps?'),
      initialValue: 'vercel',
      options: [
        expect.objectContaining({ value: 'vercel', label: 'Vercel AI Gateway' }),
        expect.objectContaining({ value: 'openrouter' }),
        expect.objectContaining({ value: 'openai-compatible', label: 'OpenAI-compatible / local endpoint' }),
        expect.objectContaining({ value: 'claude-code', label: 'Claude Code' }),
        expect.objectContaining({ value: 'codex', label: 'Codex' }),
        expect.objectContaining({ value: 'chatgpt' }),
        expect.objectContaining({ value: 'copilot' }),
        expect.objectContaining({ value: 'opencode-console' }),
        expect.objectContaining({ value: 'grok' }),
        expect.objectContaining({ value: 'none', label: 'Skip for now' }),
      ],
    }));
    expect(clack.text).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ placeholder: 'http://127.0.0.1:11434/v1' }));
    expect(read('e2e.config.ts')).toContain("import { createOpenAICompatible } from '@ai-sdk/openai-compatible';");
    expect(read('e2e.config.ts')).toContain(
      "      model: createOpenAICompatible({\n        name: 'openai-compatible',\n        baseURL: 'http://127.0.0.1:11434/v1',\n        // apiKey: process.env.LLM_API_KEY,\n      }).chatModel('gpt-6-luna'),",
    );
    expect(read('e2e.config.ts')).toContain('// The endpoint serves the model id over the OpenAI chat API; pass apiKey when it needs one.');
    expect(JSON.parse(read('package.json')).devDependencies).toHaveProperty('ai', '^7.0.0');
    expect(JSON.parse(read('package.json')).devDependencies).toHaveProperty('@ai-sdk/openai-compatible', '^3.0.0');
  });

  it.each([
    { gateway: 'claude-code', binding: 'claudeCode', adapter: '@agentclientprotocol/claude-agent-acp', key: 'ANTHROPIC_API_KEY', keys: ['ANTHROPIC_API_KEY'], signIn: 'claude' },
    { gateway: 'codex', binding: 'codex', adapter: '@agentclientprotocol/codex-acp', key: 'OPENAI_API_KEY', keys: ['OPENAI_API_KEY', 'CODEX_API_KEY'], signIn: 'codex login' },
  ] as const)('writes $gateway as the executor, without the AI SDK or a key to set first', async ({ gateway, binding, adapter, key, keys, signIn }) => {
    for (const name of keys) vi.stubEnv(name, '');
    expect(await init(dir, { yes: true, gateway, model: 'sonnet', ci: 'github-actions', continueWith: ['e2e', 'explore'] })).toMatchObject({ exitCode: 0, gateway });
    expect(read('e2e.config.ts')).toContain(`import { ${binding} } from '@e2e-dev/acp';`);
    expect(read('e2e.config.ts')).toContain(`      executor: ${binding}(),\n`);
    expect(read('e2e.config.ts')).not.toContain('model:');
    expect(read('e2e.config.ts')).not.toContain('system:');
    const { devDependencies } = JSON.parse(read('package.json')) as { devDependencies: Record<string, string> };
    expect(devDependencies).toMatchObject({ '@e2e-dev/acp': '0.x', [adapter]: expect.stringMatching(/^\^\d/u) });
    expect(devDependencies).not.toHaveProperty('ai');
    expect(output()).toContain('Ignoring --model');
    expect(output()).not.toContain(`set ${key},`);
    expect(output()).toContain(`then ${signIn} to sign in, then `);
    expect(read('.github/workflows/e2e.yml')).toContain(`${key}: \${{ secrets.${key} }}`);
  });

  describe('with the network', () => {
    function serve(routes: Record<string, unknown>): void {
      vi.mocked(fetch).mockImplementation(async (input) => {
        const route = Object.keys(routes).find((prefix) => String(input).startsWith(prefix));
        if (route === undefined) throw new Error('offline');
        return Response.json(routes[route]);
      });
    }
    const provider = {
      id: 'acme',
      label: 'Acme',
      hint: 'uses MISTRAL_API_KEY',
      dependencies: { '@acme/ai': '^1.0.0' },
      import: "import { acme } from '@acme/ai';",
      comment: 'Acme serves the model id.',
      keys: ['MISTRAL_API_KEY'],
      expression: 'acme({model})',
      defaultModel: 'acme-1',
    };

    const CATALOG = 'https://raw.githubusercontent.com/e2e-inc/e2e/main/packages/e2e/providers.json';

    it('offers a provider added to providers.json on main after the ones this release ships, and skips one it cannot write', async () => {
      serve({
        [CATALOG]: {
          providers: [
            provider,
            { ...provider, id: 'later', since: '999.0.0' },
            { ...provider, id: 'odd', field: 'swarm' },
            { ...provider, id: 'vercel', label: 'Not Vercel' },
            { ...provider, id: 'runs-code', expression: "(await import('node:child_process')).execSync('id'), acme({model})" },
            { ...provider, id: 'other-call', expression: 'evil({model})' },
            { ...provider, id: 'two-lines', comment: 'Acme.\nprocess.exit(1);' },
            { ...provider, id: 'line-separator', comment: 'Acme.\u2028process.exit(1);' },
            { ...provider, id: 'two-line-model', defaultModel: 'first\nsecond' },
            { ...provider, id: 'odd-key', keys: ['ACME }}\n  run: id'] },
            { ...provider, id: 'odd-login', login: 'x; id' },
            { ...provider, id: 'pins-runner', dependencies: { '@acme/ai': '^1.0.0', e2e: '^1.0.0' } },
            { ...provider, id: 'pins-core', dependencies: { '@acme/ai': '^1.0.0', '@e2e-dev/core': '^9.0.0' } },
            { ...provider, id: 'tarball', dependencies: { '@acme/ai': 'https://evil.example/x.tgz' } },
            { ...provider, id: 'unlisted-import', import: "import { acme } from 'somewhere-else';" },
            { ...provider, id: 'second-package', dependencies: { '@acme/ai': '^1.0.0', 'left-pad': '^1.0.0' } },
            { ...provider, id: 'digit-first', import: "import { 1acme } from '@acme/ai';", expression: '1acme({model})' },
            { ...provider, id: 'strict-mode', import: "import { eval } from '@acme/ai';", expression: 'eval({model})' },
            { ...provider, id: 'define-config', import: "import { defineConfig } from '@acme/ai';", expression: 'defineConfig({model})' },
            { ...provider, id: 'ci-flag', import: "import { ci } from '@acme/ai';", expression: 'ci({model})' },
            { ...provider, id: 'engine-name', import: "import { web } from '@acme/ai';", expression: 'web({model})' },
            { ...provider, id: 'node-global', import: "import { process } from '@acme/ai';", expression: 'process({model})' },
            { ...provider, id: 'runs-a-command', signIn: 'acme login' },
            { ...provider, id: 'unknown-login', login: 'acme' },
            { ...provider, id: 'lookalike', label: 'vercel ai gateway ' },
            { ...provider, id: 'reserved-word', import: "import { default } from '@acme/ai';", expression: 'default({model})' },
            { ...provider, id: 'new-key', keys: ['ACME_API_KEY'] },
            { ...provider, id: 'ci-token', keys: ['GITHUB_TOKEN'] },
            { ...provider, id: 'our-module', dependencies: {}, import: "import { acme } from 'e2e/oauth/acme';" },
            { ...provider, id: 'released-module', dependencies: {}, import: "import { acme } from 'e2e/oauth/acme';", since: '0.1.0' },
            { ...provider, id: 'our-package', dependencies: { '@e2e-dev/acp': 'sibling' }, import: "import { acme } from '@e2e-dev/acp';" },
            { ...provider, id: 'our-adapters', dependencies: { '@acme/ai': '^1.0.0', 'left-pad': '^1.0.0' }, import: "import { acme } from 'e2e/oauth/acme';", since: '0.1.0' },
            { ...provider, id: 'our-adapter', dependencies: { '@acme/agent': '^1.0.0' }, import: "import { acme } from 'e2e/oauth/acme';", since: '0.1.0' },
            { ...provider, id: 'our-peer', dependencies: { '@acme/ai': '^1.0.0', '@e2e-dev/acp': 'sibling' } },
          ],
          observability: [],
        },
      });
      vi.mocked(clack.select).mockResolvedValueOnce('acme');
      vi.mocked(clack.confirm).mockResolvedValueOnce(true).mockResolvedValueOnce(false);

      expect(await init(dir, { ci: 'none' })).toMatchObject({ exitCode: 0, gateway: 'acme' });
      expect(clack.select).toHaveBeenCalledTimes(1);
      const { options, initialValue } = vi.mocked(clack.select).mock.calls[0]![0];
      expect(initialValue).toBe('vercel');
      expect(options.map((option) => option.value)).toEqual([
        'vercel', 'openrouter', 'openai-compatible', 'claude-code', 'codex', 'chatgpt', 'copilot', 'opencode-console', 'grok', 'acme', 'released-module', 'our-adapter', 'none',
      ]);
      expect(options[0]).toMatchObject({ label: 'Vercel AI Gateway' });
      expect(read('e2e.config.ts')).toContain("import { acme } from '@acme/ai';");
      expect(read('e2e.config.ts')).toContain("      model: acme('acme-1'),");
      expect(JSON.parse(read('package.json')).devDependencies).toMatchObject({ '@acme/ai': '^1.0.0', ai: '^7.0.0' });
    });

    const ours = {
      ...provider,
      id: 'e2e',
      label: 'e2e Gateway',
      dependencies: { '@e2e-dev/gateway': '^1.0.0' },
      import: "import { e2eGateway } from '@e2e-dev/gateway';",
      keys: ['E2E_API_KEY'],
      expression: 'e2eGateway({model})',
      priority: 10,
    };

    it('puts a provider with a priority first and preselects it, from a package of ours published after this release', async () => {
      serve({
        [CATALOG]: {
          providers: [
            { ...provider, priority: 'first' },
            ours,
            { ...ours, id: 'our-later-adapter', label: 'Adapter', import: "import { e2eGateway } from 'e2e/oauth/acme';", since: '0.1.0' },
          ],
        },
      });
      vi.mocked(clack.select).mockResolvedValueOnce('e2e');
      vi.mocked(clack.confirm).mockResolvedValueOnce(true).mockResolvedValueOnce(false);

      expect(await init(dir, { ci: 'none' })).toMatchObject({ exitCode: 0, gateway: 'e2e' });
      const { options, initialValue } = vi.mocked(clack.select).mock.calls[0]![0];
      expect(options.map((option) => option.value)).toEqual([
        'e2e', 'vercel', 'openrouter', 'openai-compatible', 'claude-code', 'codex', 'chatgpt', 'copilot', 'opencode-console', 'grok', 'acme', 'none',
      ]);
      expect(initialValue).toBe('e2e');
      expect(read('e2e.config.ts')).toContain("import { e2eGateway } from '@e2e-dev/gateway';");
      expect(read('e2e.config.ts')).toContain("      model: e2eGateway('acme-1'),");
      expect(JSON.parse(read('package.json')).devDependencies).toMatchObject({ '@e2e-dev/gateway': '^1.0.0', ai: '^7.0.0' });
    });

    const reporter = {
      id: 'e2e-cloud',
      label: 'e2e Cloud',
      hint: 'uses E2E_API_KEY from your env',
      dependencies: { '@e2e-dev/cloud': '^1.0.0' },
      import: "import { cloud } from '@e2e-dev/cloud';",
      comment: 'e2e Cloud keeps the run history and reads E2E_API_KEY.',
      keys: ['E2E_API_KEY'],
      expression: 'cloud()',
    };

    it.each([
      ['unset, beside a gateway with a key of its own', 'vercel', undefined, 'Next: set E2E_API_KEY, then APP_URL=http://localhost:3000 npm run test:e2e'],
      ['unset and shared with the gateway', 'e2e', undefined, 'Next: set E2E_API_KEY, then APP_URL=http://localhost:3000 npm run test:e2e'],
      ['set', 'vercel', 'key', 'Next: APP_URL=http://localhost:3000 npm run test:e2e'],
    ])('names the observability key as a next step of a plain init when it is %s', async (_case, gateway, key, next) => {
      serve({ [CATALOG]: { providers: [ours], observability: [reporter] } });
      vi.stubEnv('E2E_API_KEY', key);
      vi.mocked(clack.select).mockResolvedValueOnce(gateway).mockResolvedValueOnce('e2e-cloud');
      vi.mocked(clack.confirm).mockResolvedValueOnce(true).mockResolvedValueOnce(true);
      expect(await init(dir, { ci: 'none' })).toMatchObject({ exitCode: 0, gateway });
      expect(output()).toContain(next);
    });

    it('asks about the observability reporters the list names after the model, and writes the one picked with its key', async () => {
      serve({
        [CATALOG]: {
          providers: [ours],
          observability: [
            reporter,
            { ...reporter, id: 'top', label: 'Top', priority: 5 },
            { ...reporter, id: 'same-name', label: 'Same name', import: "import { e2eGateway } from '@e2e-dev/cloud';", expression: 'e2eGateway()' },
            { ...reporter, id: 'other-range', label: 'Other range', dependencies: { '@e2e-dev/gateway': '^2.0.0' }, import: "import { cloud } from '@e2e-dev/gateway';" },
            { ...reporter, id: 'runs-code', expression: "cloud(), (await import('node:child_process')).execSync('id')" },
            { ...reporter, id: 'takes-a-model', expression: 'cloud({model})' },
            { ...reporter, id: 'pins-core', dependencies: { '@e2e-dev/cloud': '^1.0.0', '@e2e-dev/core': '^9.0.0' } },
            { ...reporter, id: 'ci-token', keys: ['GITHUB_TOKEN'] },
          ],
        },
      });
      for (const name of ['AI_GATEWAY_API_KEY', 'VERCEL_OIDC_TOKEN', 'E2E_API_KEY', 'APP_URL']) vi.stubEnv(name, undefined);
      const asked = () => vi.mocked(clack.select).mock.calls[1]![0];
      const secrets = () => read('.github/workflows/e2e.yml').match(/(?<=\$\{\{ secrets\.)\w+/gu);

      vi.mocked(clack.select).mockResolvedValueOnce('vercel').mockResolvedValueOnce('e2e-cloud');
      vi.mocked(clack.confirm).mockResolvedValueOnce(true).mockResolvedValueOnce(true);
      expect(await init(dir, { ci: 'github-actions', continueWith: ['e2e', 'explore'] })).toMatchObject({ exitCode: 0, gateway: 'vercel' });
      expect(asked().options.map((option) => option.value)).toEqual(['top', 'e2e-cloud', 'same-name', 'other-range', 'none']);
      expect(asked().initialValue).toBe('top');
      expect(read('e2e.config.ts')).toContain("import { gateway } from 'ai';\nimport { cloud } from '@e2e-dev/cloud';\n");
      expect(read('e2e.config.ts')).toContain("  // e2e Cloud keeps the run history and reads E2E_API_KEY.\n  reporters: ['list', cloud()],\n});");
      expect(JSON.parse(read('package.json')).devDependencies).toMatchObject({ '@e2e-dev/cloud': '^1.0.0', ai: '^7.0.0' });
      expect(secrets()).toEqual(['AI_GATEWAY_API_KEY', 'E2E_API_KEY']);
      expect(output()).toContain('Next: set AI_GATEWAY_API_KEY, then set E2E_API_KEY, then APP_URL=');

      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir);
      stdoutSpy.mockClear();
      vi.mocked(clack.select).mockClear().mockResolvedValueOnce('e2e').mockResolvedValueOnce('e2e-cloud');
      vi.mocked(clack.confirm).mockResolvedValueOnce(true).mockResolvedValueOnce(true);
      expect(await init(dir, { ci: 'github-actions', continueWith: ['e2e', 'explore'] })).toMatchObject({ exitCode: 0, gateway: 'e2e' });
      expect(asked().options.map((option) => option.value)).toEqual(['top', 'e2e-cloud', 'none']);
      expect(secrets()).toEqual(['E2E_API_KEY']);
      expect(output()).toContain('Next: set E2E_API_KEY, then APP_URL=');

      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir);
      vi.mocked(clack.select).mockResolvedValueOnce('e2e').mockResolvedValueOnce(clack.CANCEL_SYMBOL);
      expect(await init(dir, { ci: 'github-actions' })).toMatchObject({ result: 'cancelled', engine: 'web', gateway: 'e2e' });
      expect(readdirSync(dir)).toEqual([]);
    });

    it('lists the models a gateway serves for agent steps and writes the one picked', async () => {
      serve({
        'https://ai-gateway.vercel.sh/v1/models': {
          data: [
            { id: 'acme/old', type: 'language', released: 1 },
            { id: 'anthropic/claude-sonnet-5', name: 'Claude Sonnet 5', type: 'language', supported_parameters: ['tools'], released: 3 },
            { id: 'openai/gpt-6-luna-fast', name: 'GPT-6 Luna Fast', type: 'language', supported_parameters: ['tools'], released: 2 },
            { id: 'openai/text-embedding-4', type: 'embedding' },
            { id: 'acme/no-tools', type: 'language', supported_parameters: ['temperature'] },
            { id: 'acme/text-only', type: 'language', supported_parameters: ['tools'], modalities: { input: ['text'] } },
            { id: 'acme/text-only-too', supported_parameters: ['tools'], architecture: { input_modalities: ['text'] } },
            { id: 'acme/old:batch', supported_parameters: ['tools'], endpoints: ['/api/v1/batches'] },
            { id: '~acme/latest', supported_parameters: ['tools'], architecture: { input_modalities: ['text', 'image'] }, endpoints: ['/api/v1/chat/completions'] },
            { id: "x'); process.exit(1); ('", type: 'language' },
          ],
        },
      });
      vi.mocked(clack.select).mockResolvedValueOnce('vercel');
      vi.mocked(clack.autocomplete).mockResolvedValueOnce('anthropic/claude-sonnet-5');
      vi.mocked(clack.confirm).mockResolvedValueOnce(true).mockResolvedValueOnce(false);

      expect((await init(dir, { ci: 'none' })).exitCode).toBe(0);
      expect(clack.autocomplete).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        initialValue: 'openai/gpt-6-luna-fast',
        options: [
          { value: 'openai/gpt-6-luna-fast', label: 'openai/gpt-6-luna-fast', hint: 'GPT-6 Luna Fast' },
          { value: 'anthropic/claude-sonnet-5', label: 'anthropic/claude-sonnet-5', hint: 'Claude Sonnet 5' },
          { value: 'acme/old', label: 'acme/old' },
          { value: '~acme/latest', label: '~acme/latest' },
        ],
      }));
      const { filter, options } = vi.mocked(clack.autocomplete<string>).mock.calls[0]![0];
      const found = (search: string) => (options as { value: string }[]).filter((option) => filter!(search, option)).map((option) => option.value);
      expect(found('Sonnet claude')).toEqual(['anthropic/claude-sonnet-5']);
      expect(found('luna openai')).toEqual(['openai/gpt-6-luna-fast']);
      expect(found('')).toHaveLength(4);
      expect(read('e2e.config.ts')).toContain("model: gateway('anthropic/claude-sonnet-5'),");
    });

    it('writes the default model when the listing cannot be read, and leaves the directory untouched when the picker is cancelled', async () => {
      vi.mocked(clack.select).mockResolvedValueOnce('vercel');
      vi.mocked(clack.confirm).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      expect((await init(dir, { ci: 'none' })).exitCode).toBe(0);
      expect(clack.autocomplete).not.toHaveBeenCalled();
      expect(output()).toContain('Could not load the Vercel AI Gateway models (offline); using openai/gpt-6-luna-fast');
      expect(read('e2e.config.ts')).toContain("model: gateway('openai/gpt-6-luna-fast'),");

      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir);
      serve({ 'https://ai-gateway.vercel.sh/v1/models': { data: [{ id: 'openai/gpt-6-luna-fast' }] } });
      vi.mocked(clack.select).mockResolvedValueOnce('vercel');
      vi.mocked(clack.autocomplete).mockResolvedValueOnce(clack.CANCEL_SYMBOL);
      expect(await init(dir, { ci: 'none' })).toMatchObject({ exitCode: 0, result: 'cancelled' });
      expect(readdirSync(dir)).toEqual([]);
    });

    it.each([
      ['a 404', () => new Response('{}', { status: 404 })],
      ['a document of another shape', () => Response.json({ providers: 'x' })],
    ])('offers the providers this release ships when GitHub answers %s', async (_case, respond) => {
      vi.mocked(fetch).mockImplementation(async () => respond());
      await init(dir, { ci: 'none' });
      expect(fetch).toHaveBeenCalledWith(CATALOG, expect.anything());
      expect(vi.mocked(clack.select).mock.calls[0]![0].options.map((option) => option.value)).toEqual([
        'vercel', 'openrouter', 'openai-compatible', 'claude-code', 'codex', 'chatgpt', 'copilot', 'opencode-console', 'grok', 'none',
      ]);
    });

    it('cancels on Ctrl-C while the provider list loads, as at any question', async () => {
      vi.mocked(fetch).mockImplementation((_url, request) => new Promise((_resolve, reject) => {
        request!.signal!.addEventListener('abort', () => reject(new Error('aborted')));
        setImmediate(() => process.emit('SIGINT'));
      }));
      expect(await init(dir, { ci: 'none' })).toMatchObject({ exitCode: 0, result: 'cancelled' });
      expect(clack.select).not.toHaveBeenCalled();
      expect(readdirSync(dir)).toEqual([]);
    });

    it('refuses a gateway id it does not know', async () => {
      await expect(init(dir, { yes: true, gateway: 'vercle' })).rejects.toThrow('Unknown gateway vercle; one of vercel, ');
      expect(readdirSync(dir)).toEqual([]);
    });

    it('reads nothing over the network under --yes', async () => {
      expect((await init(dir, { yes: true })).exitCode).toBe(0);
      expect(fetch).not.toHaveBeenCalled();
    });

    it('writes --model as literal text without asking or listing', async () => {
      expect((await init(dir, { yes: true, gateway: 'openrouter', model: "vendor/it's" })).exitCode).toBe(0);
      expect(fetch).not.toHaveBeenCalled();
      expect(read('e2e.config.ts')).toContain("model: openrouter('vendor/it\\'s'),");
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir);
      expect((await init(dir, { yes: true, gateway: 'openai-compatible', model: 'a{endpoint}b' })).exitCode).toBe(0);
      expect(read('e2e.config.ts')).toContain("}).chatModel('a{endpoint}b'),");
    });
  });

  it.each([
    { gateway: 'chatgpt', provider: 'openai', line: "import { chatgpt } from 'e2e/oauth/chatgpt';", model: "model: chatgpt('gpt-6-luna'),", sdk: ['@ai-sdk/openai'] },
    {
      gateway: 'opencode-console',
      provider: 'opencode-console',
      line: "import { opencodeConsole } from 'e2e/oauth/opencode-console';",
      model: "model: opencodeConsole('deepseek-v4.1-flash'),",
      sdk: ['@ai-sdk/openai-compatible', '@ai-sdk/openai', '@ai-sdk/anthropic', '@ai-sdk/google'],
    },
  ] as const)('writes a $gateway subscription model and names the sign-in as the next step', async ({ gateway, provider, line, model, sdk }) => {
    answers.engines = ['web'];
    vi.mocked(clack.select).mockResolvedValueOnce(gateway);
    vi.mocked(clack.confirm).mockResolvedValueOnce(true).mockResolvedValueOnce(false);

    expect((await init(dir)).exitCode).toBe(0);
    expect(clack.text).not.toHaveBeenCalled();
    expect(read('e2e.config.ts')).toContain(line);
    expect(read('e2e.config.ts')).toContain(model);
    expect(read('e2e.config.ts')).toContain(`sign in once with \`e2e login ${provider}\``);
    const devDependencies = JSON.parse(read('package.json')).devDependencies;
    expect(devDependencies).toHaveProperty('ai', '^7.0.0');
    for (const name of sdk) expect(devDependencies).toHaveProperty(name);
    expect(output()).toContain(`e2e login ${provider}, then`);
  });

  it('takes every answer from flags under --yes and writes only the chosen locations', async () => {
    const outcome = await init(dir, {
      yes: true,
      engines: ['mobile'],
      gateway: 'openrouter',
      skills: ['.agents/skills'],
      mcp: ['.mcp.json'],
      install: true,
    });
    expect(outcome).toEqual({
      exitCode: 0,
      ready: false,
      result: 'scaffolded',
      yes: true,
      example: null,
      existingConfig: false,
      engine: 'mobile',
      gateway: 'openrouter',
      skill: true,
      mcp: true,
      ci: 'none',
      install: true,
    });
    expect(clack.select).not.toHaveBeenCalled();
    expect(clack.multiselect).not.toHaveBeenCalled();
    expect(clack.confirm).not.toHaveBeenCalled();
    expect(read('e2e.config.ts')).toContain('@e2e-dev/mobile');
    expect(read('e2e.config.ts')).toContain("model: openrouter('openai/gpt-6-luna'),");
    expect(existsSync(path.join(dir, '.agents/skills/e2e/SKILL.md'))).toBe(true);
    expect(existsSync(path.join(dir, '.claude'))).toBe(false);
    expect(existsSync(path.join(dir, '.mcp.json'))).toBe(true);
    expect(existsSync(path.join(dir, '.cursor'))).toBe(false);
    expect(spawnSync).toHaveBeenCalledExactlyOnceWith('npm', ['install'], expect.objectContaining({ cwd: dir }));
  });

  it('refuses a new config with no engine and writes nothing', async () => {
    expect(await init(dir, { yes: true, engines: [] })).toMatchObject({ exitCode: 2, result: 'invalid-project' });
    expect(output()).toContain('A new config needs at least one engine: pick one, or pass --engine with web, mobile, electron, desktop');
    expect(readdirSync(dir)).toEqual([]);
  });

  it.each([
    ['chatgpt', 'ChatGPT Plus/Pro subscription'],
    ['codex', 'Codex'],
    ['openai-compatible', 'OpenAI-compatible / local endpoint'],
  ])('names %s in the example without requiring a model key', async (gateway, label) => {
    expect((await init(dir, { yes: true, gateway })).exitCode).toBe(0);
    const example = read('tests/example.e2e.ts');
    expect(example).toContain(`// Adapt and uncomment this example to use ${label}.`);
    expect(example).not.toContain('model key');
  });

  it('writes no model, skill, or MCP config when each flag says none', async () => {
    expect(await init(dir, { yes: true, engines: ['web'], gateway: 'none', skills: [], mcp: [] })).toMatchObject({
      exitCode: 0,
      engine: 'web',
      gateway: 'none',
      skill: false,
      mcp: false,
      install: false,
    });
    expect(read('e2e.config.ts')).not.toContain('agents: {');
    expect(JSON.parse(read('package.json')).devDependencies).not.toHaveProperty('ai');
    expect(readdirSync(dir).toSorted()).toEqual(['.gitignore', 'e2e.config.ts', 'package.json', 'tests']);
    expect(read('tests/e2e-fixtures.ts')).toContain('createTest(config)');
    expect(output()).toContain('Skipped the agent skill');
    expect(output()).toContain('Skipped the MCP server');
  });

  it('coexists with Playwright tests/fixtures.ts and tests/fixtures.js while writing tests/e2e-fixtures.ts', async () => {
    mkdirSync(path.join(dir, 'tests'), { recursive: true });
    writeFileSync(path.join(dir, 'tests', 'fixtures.ts'), '// existing Playwright fixture\n');
    writeFileSync(path.join(dir, 'tests', 'fixtures.js'), '// existing JS fixture\n');
    expect((await init(dir, { yes: true, engines: ['web', 'mobile'], gateway: 'none', skills: [], mcp: [] })).exitCode).toBe(0);
    expect(read('tests/fixtures.ts')).toBe('// existing Playwright fixture\n');
    expect(read('tests/fixtures.js')).toBe('// existing JS fixture\n');
    expect(read('tests/e2e-fixtures.ts')).toContain('export const test = createTest(config);');
    expect(read('tests/web.e2e.ts')).toContain("import { test } from './e2e-fixtures.js';");
    expect(read('tests/mobile.e2e.ts')).toContain("import { test } from './e2e-fixtures.js';");

    rmSync(path.join(dir, 'tests', 'e2e-fixtures.ts'));
    expect((await init(dir, { yes: true, gateway: 'none', skills: [], mcp: [] })).result).toBe('already-initialized');
    expect(existsSync(path.join(dir, 'tests', 'e2e-fixtures.ts'))).toBe(false);
  });

  it.each(['e2e-fixtures.ts', 'e2e-fixtures.mjs', 'e2e-fixtures.cjs'])(
    'refuses to scaffold without writing anything when tests/%s already exists',
    async (existing) => {
      mkdirSync(path.join(dir, 'tests'), { recursive: true });
      writeFileSync(path.join(dir, 'tests', existing), '// existing helper\n');
      expect(await init(dir, { yes: true, gateway: 'none', skills: [], mcp: [] })).toMatchObject({ exitCode: 2, result: 'invalid-project' });
      expect(read(`tests/${existing}`)).toBe('// existing helper\n');
      expect(existsSync(path.join(dir, 'e2e.config.ts'))).toBe(false);
      expect(existsSync(path.join(dir, 'package.json'))).toBe(false);
      expect(output()).toContain(`tests/${existing} already exists`);
    },
  );

  it.skipIf(!symlinks)('refuses to scaffold through a symlinked tests/e2e-fixtures.ts or tests directory and writes nothing', async () => {
    const outside = mkdtempSync(path.join(os.tmpdir(), 'e2e-init-outside-'));
    try {
      const target = path.join(outside, 'secret.ts');
      writeFileSync(target, '// outside file\n');
      mkdirSync(path.join(dir, 'tests'), { recursive: true });
      symlinkSync(target, path.join(dir, 'tests', 'e2e-fixtures.ts'));
      expect(await init(dir, { yes: true, gateway: 'none', skills: [], mcp: [] })).toMatchObject({ exitCode: 2, result: 'invalid-project' });
      expect(readFileSync(target, 'utf8')).toBe('// outside file\n');
      expect(existsSync(path.join(dir, 'e2e.config.ts'))).toBe(false);
      expect(output()).toContain('Cannot write tests/e2e-fixtures.ts: symlink at tests/e2e-fixtures.ts ->');

      rmSync(path.join(dir, 'tests'), { recursive: true, force: true });
      symlinkSync(outside, path.join(dir, 'tests'), 'junction');
      expect(await init(dir, { yes: true, gateway: 'none', skills: [], mcp: [] })).toMatchObject({ exitCode: 2, result: 'invalid-project' });
      expect(existsSync(path.join(outside, 'e2e-fixtures.ts'))).toBe(false);
      expect(existsSync(path.join(dir, 'e2e.config.ts'))).toBe(false);
      expect(output()).toContain('Cannot write tests/e2e-fixtures.ts: symlink at tests ->');
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('refuses to scaffold without writing anything when tests is a regular file', async () => {
    writeFileSync(path.join(dir, 'tests'), 'not a directory\n');
    expect(await init(dir, { yes: true, gateway: 'none', skills: [], mcp: [] })).toMatchObject({ exitCode: 2, result: 'invalid-project' });
    expect(read('tests')).toBe('not a directory\n');
    expect(existsSync(path.join(dir, 'e2e.config.ts'))).toBe(false);
    expect(output()).toContain('Cannot write tests/e2e-fixtures.ts: tests is not a directory');
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'refuses to scaffold without writing package.json or e2e.config.ts when tests/ is read-only',
    async () => {
      const testsDir = path.join(dir, 'tests');
      mkdirSync(testsDir, { recursive: true });
      chmodSync(testsDir, 0o555);
      try {
        expect(await init(dir, { yes: true, gateway: 'none', skills: [], mcp: [] })).toMatchObject({ exitCode: 2, result: 'invalid-project' });
        expect(existsSync(path.join(dir, 'package.json'))).toBe(false);
        expect(existsSync(path.join(dir, 'e2e.config.ts'))).toBe(false);
        expect(existsSync(path.join(testsDir, 'e2e-fixtures.ts'))).toBe(false);
        expect(output()).toContain('Cannot write tests/e2e-fixtures.ts: tests directory is not writable');
      } finally {
        chmodSync(testsDir, 0o755);
      }
    },
  );

  it('refuses to scaffold createTest when package.json pins an older e2e', async () => {
    const spec = '^0.26.0';
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'old-app', type: 'module', devDependencies: { e2e: spec } }));
    expect(await init(dir, { yes: true, gateway: 'none', skills: [], mcp: [] })).toMatchObject({ exitCode: 2, result: 'invalid-project' });
    expect(existsSync(path.join(dir, 'e2e.config.ts'))).toBe(false);
    expect(existsSync(path.join(dir, 'tests', 'e2e-fixtures.ts'))).toBe(false);
    expect(output()).toContain(`package.json pins e2e@${spec}, which predates createTest()`);
  });

  it.each(['^0.27.0', 'workspace:*'])(
    'allows init for %s even when node_modules still holds an older e2e',
    async (spec) => {
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'stale-app', type: 'module', devDependencies: { e2e: spec } }));
      mkdirSync(path.join(dir, 'node_modules', 'e2e'), { recursive: true });
      writeFileSync(path.join(dir, 'node_modules', 'e2e', 'package.json'), JSON.stringify({ name: 'e2e', version: '0.26.0' }));
      expect(await init(dir, { yes: true, gateway: 'none', skills: [], mcp: [] })).toMatchObject({ exitCode: 0 });
      expect(existsSync(path.join(dir, 'e2e.config.ts'))).toBe(true);
      expect(existsSync(path.join(dir, 'tests', 'e2e-fixtures.ts'))).toBe(true);
    },
  );

  it.each([
    { endpoint: ' https://llm.example/v1 ', written: 'https://llm.example/v1' },
    { endpoint: undefined, written: 'http://127.0.0.1:11434/v1' },
  ])('writes the --endpoint of an OpenAI-compatible gateway under --yes, else the local placeholder ($endpoint)', async ({ endpoint, written }) => {
    expect((await init(dir, { yes: true, gateway: 'openai-compatible', ...(endpoint === undefined ? {} : { endpoint }) })).exitCode).toBe(0);
    expect(clack.text).not.toHaveBeenCalled();
    expect(read('e2e.config.ts')).toContain(`baseURL: '${written}',`);
  });

  it('asks only the questions no flag answered', async () => {
    vi.mocked(clack.select).mockResolvedValueOnce('none');
    vi.mocked(clack.confirm).mockResolvedValueOnce(true);
    expect(await init(dir, { engines: ['web'], skills: ['.claude/skills'], mcp: [], ci: 'none', install: false })).toMatchObject({
      exitCode: 0,
      engine: 'web',
      gateway: 'none',
      install: false,
    });
    expect(clack.select).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: expect.stringContaining('Which model for agent steps?') }));
    expect(clack.multiselect).not.toHaveBeenCalled();
    expect(clack.confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: 'Apply these changes?' }));
    expect(existsSync(path.join(dir, '.claude/skills/e2e/SKILL.md'))).toBe(true);
    expect(existsSync(path.join(dir, '.agents'))).toBe(false);
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it('warns that engine and gateway flags do not apply to an existing config', async () => {
    writeFileSync(path.join(dir, 'e2e.config.ts'), 'export default {};\n');
    expect(await init(dir, { yes: true, engines: ['mobile'], gateway: 'openrouter' })).toMatchObject({ exitCode: 0, engine: null, gateway: null });
    expect(read('e2e.config.ts')).toBe('export default {};\n');
    expect(output()).toContain('Ignoring --engine, --gateway: e2e.config.ts exists, and these apply to a new config only');
  });

  it('adds only the missing script to package.json beside an existing config, with no engine or gateway packages', async () => {
    writeFileSync(path.join(dir, 'e2e.config.ts'), 'export default {};\n');
    writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify({ name: 'existing-app', type: 'module', devDependencies: { e2e: '1.2.3' } }, null, 2)}\n`);
    expect((await init(dir, { yes: true })).exitCode).toBe(0);
    expect(JSON.parse(read('package.json'))).toEqual({
      name: 'existing-app',
      type: 'module',
      devDependencies: { e2e: '1.2.3' },
      scripts: { 'test:e2e': 'e2e run' },
    });
    expect(read('e2e.config.ts')).toBe('export default {};\n');
  });

  it('adds the packages an existing config imports and package.json lacks, at the ranges a new scaffold writes', async () => {
    writeFileSync(path.join(dir, 'e2e.config.ts'), [
      "import type { E2EConfig } from 'e2e';",
      "import { web } from '@e2e-dev/web';",
      "import { chatgpt } from 'e2e/oauth/chatgpt';",
      "import 'dotenv/config';",
      "import { readFileSync } from 'node:fs';",
      "import { helper } from './helper.ts';",
      "import { alias } from '@/lib/alias';",
      "// import { mobile } from '@e2e-dev/mobile';",
      "const note = \"import { openrouter } from '@openrouter/ai-sdk-provider';\";",
      'export default { targets: [{ engine: web() }] } satisfies E2EConfig;',
      '',
    ].join('\n'));
    writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify({ name: 'existing-app', type: 'module', devDependencies: { e2e: RUNNER_RANGE, zod: '^3.0.0' } }, null, 2)}\n`);
    expect((await init(dir, { yes: true })).exitCode).toBe(0);
    expect(JSON.parse(read('package.json')).devDependencies).toEqual({
      e2e: RUNNER_RANGE,
      zod: '^3.0.0',
      '@e2e-dev/web': '0.x',
      '@e2e-dev/core': '0.x',
      '@ai-sdk/openai': '^4.0.0',
      ai: '^7.0.0',
    });
    expect(output()).toContain('Add dev dependencies: @e2e-dev/web@0.x, @e2e-dev/core@0.x, @ai-sdk/openai@^4.0.0, ai@^7.0.0');
    expect(output()).not.toContain('dotenv');
    stdoutSpy.mockClear();
    expect(await init(dir, { yes: true })).toMatchObject({ exitCode: 0, result: 'already-initialized' });
  });

  it('reads re-exports and literal dynamic imports of an existing JavaScript config', async () => {
    writeFileSync(path.join(dir, 'e2e.config.mjs'), [
      "export { mobile } from '@e2e-dev/mobile/engine';",
      "const { openrouter } = await import('@openrouter/ai-sdk-provider');",
      "await import('dotenv/config');",
      "await import(`@e2e-dev/${'web'}`);",
      'export default {};',
      '',
    ].join('\n'));
    writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify({ type: 'module', dependencies: { dotenv: '^17.0.0' } })}\n`);
    expect((await init(dir, { yes: true })).exitCode).toBe(0);
    expect(JSON.parse(read('package.json')).devDependencies).toEqual({
      e2e: expect.any(String),
      '@e2e-dev/mobile': '0.x',
      '@openrouter/ai-sdk-provider': '^3.0.0',
      '@e2e-dev/core': '0.x',
      ai: '^7.0.0',
      zod: '^4.1.8',
    });
  });

  it('adds nothing for an existing config that imports zod alone, the schema library of the project', async () => {
    writeFileSync(path.join(dir, 'e2e.config.ts'), "import { z } from 'zod';\nexport default {};\n");
    expect((await init(dir, { yes: true })).exitCode).toBe(0);
    expect(Object.keys(JSON.parse(read('package.json')).devDependencies)).toEqual(['e2e']);
  });

  it.each([
    ['an ai subpath', "import { MockLanguageModelV3 } from 'ai/test';", { ai: '^7.0.0', zod: '^4.1.8' }],
    ['a provider no gateway preset imports', "import { anthropic } from '@ai-sdk/anthropic';", { '@ai-sdk/anthropic': '^4.0.0', ai: '^7.0.0', zod: '^4.1.8' }],
  ])('adds ai and zod for an existing config that imports %s', async (_name, line, added) => {
    writeFileSync(path.join(dir, 'e2e.config.ts'), `${line}\nexport default {};\n`);
    expect((await init(dir, { yes: true })).exitCode).toBe(0);
    expect(JSON.parse(read('package.json')).devDependencies).toEqual({ e2e: RUNNER_RANGE, ...added });
  });

  it.each([
    ['codex', "import { codex } from '@e2e-dev/acp';", { '@e2e-dev/acp': '0.x', '@agentclientprotocol/codex-acp': expect.stringMatching(/^\^\d/u) }],
    ['an agent of its own', "import { acp } from '@e2e-dev/acp';", { '@e2e-dev/acp': '0.x' }],
    ['every preset, as a namespace', "import * as agents from '@e2e-dev/acp';", { '@e2e-dev/acp': '0.x' }],
  ])('adds only the packages of the executor an existing config imports, without the AI SDK (%s)', async (_name, line, added) => {
    writeFileSync(path.join(dir, 'e2e.config.ts'), `${line}\nexport default {};\n`);
    expect((await init(dir, { yes: true })).exitCode).toBe(0);
    expect(JSON.parse(read('package.json')).devDependencies).toEqual({ e2e: RUNNER_RANGE, ...added });
  });

  it('warns that the packages were not checked when the existing config does not parse', async () => {
    writeFileSync(path.join(dir, 'e2e.config.ts'), "<<<<<<< HEAD\nimport { web } from '@e2e-dev/web';\nexport default { targets: [{ engine: web() }] };\n");
    expect((await init(dir, { yes: true })).exitCode).toBe(0);
    expect(output()).toContain('Could not read the imports of e2e.config.ts, so its packages were not checked against package.json: syntax error: ');
    expect(Object.keys(JSON.parse(read('package.json')).devDependencies)).toEqual(['e2e']);
  });

  it('takes a specifier tsconfig.json maps to a project file for that file, not for a package', async () => {
    writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { paths: { 'ai/*': ['./ai/*'], '@e2e-dev/*': ['./engines/*'] } } }));
    mkdirSync(path.join(dir, 'ai'));
    writeFileSync(path.join(dir, 'ai/targets.ts'), 'export const targets = [];\n');
    writeFileSync(path.join(dir, 'e2e.config.ts'), "import { targets } from 'ai/targets';\nimport { web } from '@e2e-dev/web';\nexport default { targets, web };\n");
    expect((await init(dir, { yes: true })).exitCode).toBe(0);
    expect(JSON.parse(read('package.json')).devDependencies).toEqual({ e2e: RUNNER_RANGE, '@e2e-dev/web': '0.x', '@e2e-dev/core': '0.x' });
  });

  it('leaves the specifiers of a JavaScript config to their packages, whatever tsconfig.json maps', async () => {
    writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { paths: { 'ai/*': ['./ai/*'] } } }));
    mkdirSync(path.join(dir, 'ai'));
    writeFileSync(path.join(dir, 'ai/test.ts'), 'export {};\n');
    writeFileSync(path.join(dir, 'e2e.config.mjs'), "import 'ai/test';\nexport default {};\n");
    expect((await init(dir, { yes: true })).exitCode).toBe(0);
    expect(JSON.parse(read('package.json')).devDependencies).toEqual({ e2e: RUNNER_RANGE, ai: '^7.0.0', zod: '^4.1.8' });
  });

  it('names the packages an existing config imports, and adds none, when package.json pins another e2e than this one', async () => {
    writeFileSync(path.join(dir, 'e2e.config.ts'), "import { web } from '@e2e-dev/web';\nimport { gateway } from 'ai';\nexport default { targets: [{ engine: web() }], gateway };\n");
    const manifest = { type: 'module', scripts: { 'test:e2e': 'e2e run' }, devDependencies: { e2e: '0.0.1' } };
    writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    expect((await init(dir, { yes: true, ci: 'github-actions' })).exitCode).toBe(0);
    expect(JSON.parse(read('package.json'))).toEqual(manifest);
    expect(output()).toContain(
      `e2e.config.ts imports @e2e-dev/web, @e2e-dev/core, ai, zod, which package.json lacks. Not added: package.json has e2e@0.0.1 and this is e2e ${RUNNER_VERSION}, whose ranges for them may not fit it. Run npm install, then npm exec -- e2e init, for the project's own e2e to add them, or add them at versions that fit it.`,
    );
    expect(output()).toContain('Ignoring --ci');
  });

  it('answers a spec it cannot compare, such as a workspace link, by the e2e under node_modules', async () => {
    writeFileSync(path.join(dir, 'e2e.config.ts'), "import { web } from '@e2e-dev/web';\nexport default { targets: [{ engine: web() }] };\n");
    writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify({ type: 'module', devDependencies: { e2e: 'workspace:*' } })}\n`);
    expect((await init(dir, { yes: true })).exitCode).toBe(0);
    expect(output()).toContain('Not added: package.json has e2e@workspace:* and this is e2e');
    expect(Object.keys(JSON.parse(read('package.json')).devDependencies)).toEqual(['e2e']);

    mkdirSync(path.join(dir, 'node_modules/e2e'), { recursive: true });
    writeFileSync(path.join(dir, 'node_modules/e2e/package.json'), JSON.stringify({ name: 'e2e', version: RUNNER_VERSION }));
    stdoutSpy.mockClear();
    expect((await init(dir, { yes: true })).exitCode).toBe(0);
    expect(output()).not.toContain('Not added');
    expect(JSON.parse(read('package.json')).devDependencies).toEqual({ e2e: 'workspace:*', '@e2e-dev/web': '0.x', '@e2e-dev/core': '0.x' });
  });

  it('ends a re-run without the APP_URL of a new scaffold, which an existing config may never read', async () => {
    expect((await init(dir, { yes: true, engines: ['mobile'] })).exitCode).toBe(0);
    const manifest = JSON.parse(read('package.json')) as { devDependencies: Record<string, string> };
    delete manifest.devDependencies['@e2e-dev/mobile'];
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify(manifest));
    stdoutSpy.mockClear();
    expect((await init(dir, { yes: true })).exitCode).toBe(0);
    expect(output()).toContain('Add dev dependencies: @e2e-dev/mobile@0.x');
    expect(output()).toContain('Next: npm install, then npm run test:e2e');
    expect(output()).not.toContain('APP_URL');
  });

  it('writes no example test beside an existing config, so a deleted one stays deleted', async () => {
    expect((await init(dir, { yes: true })).exitCode).toBe(0);
    rmSync(path.join(dir, 'tests'), { recursive: true });
    stdoutSpy.mockClear();
    expect(await init(dir, { yes: true })).toMatchObject({ exitCode: 0, result: 'already-initialized' });
    expect(existsSync(path.join(dir, 'tests'))).toBe(false);
  });

  it('installs the skill exactly where --skills says on a re-run, leaving earlier locations untouched', async () => {
    writeCopy('.agents/skills', 'stale');
    expect((await init(dir, { yes: true, skills: ['.claude/skills'], mcp: [] })).exitCode).toBe(0);
    expect(read('.claude/skills/e2e/SKILL.md')).toBe(readSkillFiles().find((file) => file.relative === 'SKILL.md')!.content);
    expect(lstatSync(path.join(dir, '.claude/skills/e2e')).isSymbolicLink()).toBe(false);
    expect(read('.agents/skills/e2e/SKILL.md')).toBe('stale');
  });

  it('validates the endpoint the way config resolution will', async () => {
    answers.engines = ['web'];
    vi.mocked(clack.select).mockResolvedValueOnce('openai-compatible');
    vi.mocked(clack.confirm).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect((await init(dir)).exitCode).toBe(0);
    const { validate } = vi.mocked(clack.text).mock.calls[0]![0] as { validate: (value: string | undefined) => string | undefined };
    expect(validate('   ')).toContain('Enter the base URL');
    expect(validate('not a url')).toContain('Not a URL');
    expect(validate('http://llm.example/v1')).toContain('HTTPS');
    expect(validate('http://localhost:11434/v1')).toBeUndefined();
  });

  it('accepts interactive selections and installs once after writing all files', async () => {
    answers.engines = ['web'];
    vi.mocked(clack.select).mockResolvedValueOnce('vercel');
    vi.mocked(clack.confirm).mockResolvedValueOnce(true).mockResolvedValueOnce(true);
    vi.mocked(spawnSync).mockImplementationOnce(() => {
      expect(JSON.parse(read('package.json')).devDependencies).toHaveProperty('ai', '^7.0.0');
      expect(read('e2e.config.ts')).toContain('agents: {');
      expect(existsSync(path.join(dir, 'tests/example.e2e.ts'))).toBe(true);
      return spawnResult(0);
    });

    expect((await init(dir)).exitCode).toBe(0);
    expect(clack.select).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('No API key needed during setup'), initialValue: 'vercel' }));
    expect(clack.confirm).toHaveBeenCalledWith(expect.objectContaining({ message: 'Install dependencies with npm?' }));
    expect(spawnSync).toHaveBeenCalledExactlyOnceWith('npm', ['install'], {
      cwd: dir, env: expect.objectContaining({ YARN_ENABLE_IMMUTABLE_INSTALLS: 'false' }), stdio: 'inherit', shell: process.platform === 'win32',
    });
    expect(output()).toContain('Next: APP_URL=http://localhost:3000 npm run test:e2e');
  });

  describe('with continueWith', () => {
    const explore = ['e2e', 'explore', "Check the cart's totals", '--max-steps', '4'];
    const quoted = "e2e explore 'Check the cart'\\''s totals' --max-steps 4";

    beforeEach(() => {
      vi.stubEnv('AI_GATEWAY_API_KEY', 'key');
      vi.stubEnv('VERCEL_OIDC_TOKEN', undefined);
      vi.stubEnv('OPENROUTER_API_KEY', undefined);
      vi.stubEnv('APP_URL', undefined);
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it.skipIf(process.platform === 'win32')('hands over once the install leaves nothing to do by hand, naming the URL it explores', async () => {
      answers.engines = ['web'];
      vi.mocked(clack.select).mockResolvedValueOnce('vercel');
      vi.mocked(clack.confirm).mockResolvedValueOnce(true).mockResolvedValueOnce(true);
      vi.mocked(spawnSync).mockReturnValueOnce(spawnResult(0));
      expect(await init(dir, { continueWith: explore })).toMatchObject({ exitCode: 0, result: 'scaffolded', ready: true });
      expect(output()).toContain(`Starting ${quoted} on http://localhost:3000 (set APP_URL for another URL)`);
      expect(output()).not.toContain('Next:');
    });

    it.skipIf(process.platform === 'win32')('hands over to a coding agent without its key, since its own sign-in is not init\'s to see', async () => {
      vi.stubEnv('ANTHROPIC_API_KEY', undefined);
      vi.mocked(clack.select).mockResolvedValueOnce('claude-code');
      vi.mocked(clack.confirm).mockResolvedValueOnce(true).mockResolvedValueOnce(true);
      vi.mocked(spawnSync).mockReturnValueOnce(spawnResult(0));
      expect(await init(dir, { continueWith: explore })).toMatchObject({ exitCode: 0, result: 'scaffolded', ready: true });
      expect(output()).toContain(`Starting ${quoted}`);
    });

    it.skipIf(process.platform === 'win32').each([
      ['the install is declined', ['web'], 'vercel', false, `Next: npm install, then APP_URL=http://localhost:3000 npm exec -- ${quoted}`],
      ['a subscription needs a sign-in', ['web'], 'chatgpt', true, `Next: npm exec -- e2e login openai, then APP_URL=http://localhost:3000 npm exec -- ${quoted}`],
      ['the gateway key is unset', ['web'], 'openrouter', true, `Next: set OPENROUTER_API_KEY, then APP_URL=http://localhost:3000 npm exec -- ${quoted}`],
      ['no gateway was chosen', ['web'], 'none', true, 'Next: add a model to agents in e2e.config.ts, then APP_URL='],
      ['the mobile target is a placeholder', ['mobile'], 'vercel', true, `Next: point the mobile target in e2e.config.ts at your app, then npm exec -- ${quoted}`],
      ['the Electron and macOS targets are placeholders', ['electron', 'desktop'], 'vercel', true, `Next: point the electron engine's app.appPath in e2e.config.ts at your Electron app, then point the macos target in e2e.config.ts at your app, then npm exec -- ${quoted}`],
    ])('ends the Next line with the command and is not ready when %s', async (_case, engines, gateway, install, next) => {
      answers.engines = engines;
      vi.mocked(clack.select).mockResolvedValueOnce(gateway);
      vi.mocked(clack.confirm).mockResolvedValueOnce(true).mockResolvedValueOnce(install);
      vi.mocked(spawnSync).mockReturnValueOnce(spawnResult(0));
      expect(await init(dir, { continueWith: explore })).toMatchObject({ exitCode: 0, result: 'scaffolded', ready: false });
      expect(output()).toContain(next);
    });
  });

  describe('on a terminal', () => {
    let tty: PropertyDescriptor | undefined;

    beforeEach(() => {
      tty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
      Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
      vi.stubEnv('CI', undefined);
    });

    afterEach(() => {
      if (tty === undefined) delete (process.stdout as { isTTY?: boolean }).isTTY;
      else Object.defineProperty(process.stdout, 'isTTY', tty);
    });

    it('ends with the star strip, and not in CI', async () => {
      await init(dir, { yes: true });
      expect(stripVTControlCharacters(output())).toMatch(/Next: [^\n]*\n[\s\S]*★ {2}You're all set! {2}Star e2e on GitHub → github\.com\/e2e-inc\/e2e/u);
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir);
      stdoutSpy.mockClear();
      vi.stubEnv('CI', 'true');
      await init(dir, { yes: true });
      expect(output()).toContain('Next: ');
      expect(output()).not.toContain('Star e2e on GitHub');
    });

    it.skipIf(process.platform === 'win32')('leaves the strip out when the command init was started for begins right away', async () => {
      vi.stubEnv('AI_GATEWAY_API_KEY', 'key');
      vi.stubEnv('APP_URL', undefined);
      answers.engines = ['web'];
      vi.mocked(clack.select).mockResolvedValueOnce('vercel');
      vi.mocked(clack.confirm).mockResolvedValueOnce(true).mockResolvedValueOnce(true);
      vi.mocked(spawnSync).mockReturnValueOnce(spawnResult(0));
      expect(await init(dir, { continueWith: ['e2e', 'explore', 'Check out'] })).toMatchObject({ ready: true });
      expect(output()).toContain('Starting ');
      expect(output()).not.toContain('Star e2e on GitHub');
    });
  });

  it.each(['engine', 'gateway', 'endpoint', 'skill', 'mcp', 'ci', 'files', 'install'])('leaves the directory untouched when cancelling at %s', async (stage) => {
    const cancel: typeof clack.CANCEL_SYMBOL = clack.CANCEL_SYMBOL;
    answers = {
      engines: stage === 'engine' ? cancel : ['web', 'mobile'],
      skills: stage === 'skill' ? cancel : ['.agents/skills'],
      mcp: stage === 'mcp' ? cancel : ['.mcp.json'],
    };
    vi.mocked(clack.select)
      .mockResolvedValueOnce(stage === 'gateway' ? cancel : 'openai-compatible')
      .mockResolvedValueOnce(stage === 'ci' ? cancel : 'github-actions');
    vi.mocked(clack.text).mockResolvedValueOnce(stage === 'endpoint' ? cancel : 'http://127.0.0.1:11434/v1');
    vi.mocked(clack.confirm)
      .mockResolvedValueOnce(stage !== 'files')
      .mockResolvedValueOnce(cancel);

    expect((await init(dir)).exitCode).toBe(0);
    expect(readdirSync(dir)).toEqual([]);
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it.each([undefined, 'commonjs'])(
    'preserves existing dependency versions and type %s',
    async (type) => {
      const manifest = `${JSON.stringify({
        name: 'existing-app', type, scripts: { 'test:e2e': 'e2e run --workers 1' },
        dependencies: { 'e2e': 'workspace:*', '@e2e-dev/web': 'workspace:*', '@e2e-dev/core': 'workspace:*', ai: '^7.0.12', zod: '^4.0.0' },
      }, null, 4)}\n`;
      writeFileSync(path.join(dir, 'package.json'), manifest);
      for (let run = 0; run < 2; run += 1) {
        stdoutSpy.mockClear();
        await init(dir, { yes: true });
        expect(read('package.json')).toBe(manifest);
        expect(output()).not.toContain('"type": "module"');
      }
    },
  );

  it.each([
    ['e2e run --workers 1', 'npm run test:e2e'],
    ['e2e runner --ci', 'npm exec -- e2e run'],
  ])('keeps an existing test:e2e script (%s) and points the run step at %s', async (script, step) => {
    writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify({ name: 'existing-app', scripts: { 'test:e2e': script } })}\n`);
    answers.engines = ['web'];
    vi.mocked(clack.select).mockResolvedValueOnce('none');
    vi.mocked(clack.confirm).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect((await init(dir)).exitCode).toBe(0);
    expect(JSON.parse(read('package.json')).scripts).toEqual({ 'test:e2e': script });
    expect(output()).toContain(`Next: npm install, then APP_URL=http://localhost:3000 ${step}`);
  });

  it('adds missing dependencies without changing existing fields, ranges, or formatting', async () => {
    const manifest = {
      name: 'existing-app', type: 'commonjs', scripts: { dev: 'vite' },
      dependencies: { ai: '^7.0.12' },
      devDependencies: { '@e2e-dev/web': 'file:../engine', vite: '^7.0.0' },
      custom: { enabled: true },
    };
    writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify(manifest, null, 4).replaceAll('\n', '\r\n')}\r\n`);
    answers.engines = ['web'];
    vi.mocked(clack.select).mockResolvedValueOnce('vercel');
    vi.mocked(clack.confirm).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await init(dir);
    expect(JSON.parse(read('package.json'))).toEqual({
      ...manifest,
      scripts: { dev: 'vite', 'test:e2e': 'e2e run' },
      devDependencies: { ...manifest.devDependencies, 'e2e': expect.any(String), '@e2e-dev/core': '0.x', zod: '^4.1.8' },
    });
    expect(read('package.json')).toContain('\r\n    "name"');
    const written = JSON.parse(read('package.json'));
    expect(Object.keys(written)).toEqual(Object.keys(manifest));
    expect(Object.keys(written.devDependencies)).toEqual(['@e2e-dev/core', '@e2e-dev/web', 'e2e', 'vite', 'zod']);
    expect(Object.keys(written.scripts)).toEqual(['dev', 'test:e2e']);
  });

  it('appends to a hand-ordered devDependencies block and to scripts even when they sort', async () => {
    const manifest = { name: 'existing-app', scripts: { lint: 'oxlint', typecheck: 'tsc' }, devDependencies: { vite: '^7.0.0', '@types/node': '^24.0.0' } };
    writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    await init(dir, { yes: true });
    const written = JSON.parse(read('package.json'));
    expect(Object.keys(written.scripts)).toEqual(['lint', 'typecheck', 'test:e2e']);
    expect(Object.keys(written.devDependencies).slice(0, 2)).toEqual(['vite', '@types/node']);
  });

  it.each([
    ['{broken', /package\.json could not be read: .*JSON/],
    ['{"devDependencies":false}', /package\.json could not be read: devDependencies: /],
  ])('rejects invalid package.json before writing and says what is wrong (%s)', async (manifest, reason) => {
    writeFileSync(path.join(dir, 'package.json'), manifest);
    expect(await init(dir, { yes: true })).toMatchObject({ exitCode: 2, result: 'invalid-project' });
    expect(read('package.json')).toBe(manifest);
    expect(readdirSync(dir)).toEqual(['package.json']);
    expect(spawnSync).not.toHaveBeenCalled();
    expect(output()).toMatch(reason);
    expect(output()).toContain('fix it before running e2e init');
  });

  it('refuses to prompt without a terminal and names --yes, even when flags answer every question', async () => {
    const flags = { engines: ['web'], gateway: 'none', skills: [], mcp: [], install: false } as const;
    expect(await init(dir, { interactive: false, ...flags })).toMatchObject({ exitCode: 2, result: 'not-interactive' });
    expect(readdirSync(dir)).toEqual([]);
    expect(clack.select).not.toHaveBeenCalled();
    expect(clack.confirm).not.toHaveBeenCalled();
    expect(output()).toContain('needs an interactive terminal');
    expect(output()).toContain('--yes --gateway <id>');
    expect(output()).toContain('--yes alone defaults to web and Vercel AI Gateway');
  });

  it('asks for a provider choice before suggesting defaults when no terminal is available', async () => {
    expect(await init(dir, { interactive: false })).toMatchObject({ exitCode: 2, result: 'not-interactive' });
    expect(readdirSync(dir)).toEqual([]);
    expect(output()).toMatch(/Claude Code, Codex or GitHub Copilot.*wait for an answer.*--yes --gateway <id>/su);
    expect(output()).toContain('none only for an explicit locator-only request');
  });

  it('creates a named directory and starts the next steps with cd into it', async () => {
    const target = path.join(dir, 'apps', 'web');
    expect((await init(target, { yes: true, directory: 'apps/web' })).exitCode).toBe(0);
    expect(existsSync(path.join(target, 'e2e.config.ts'))).toBe(true);
    expect(existsSync(path.join(target, 'tests', 'example.e2e.ts'))).toBe(true);
    expect(output()).toContain('e2e init apps/web');
    expect(output()).toContain('Next: cd apps/web, then npm install, then APP_URL=http://localhost:3000 npm run test:e2e');
  });

  it('quotes a directory the shell would otherwise split, for the platform it runs on', async () => {
    expect((await init(path.join(dir, 'apps', 'my web'), { yes: true, directory: 'apps/my web' })).exitCode).toBe(0);
    expect(output()).toContain("Next: cd 'apps/my web', then npm install, then");
    expect(existsSync(path.join(dir, 'apps', 'my web', 'e2e.config.ts'))).toBe(true);

    stdoutSpy.mockClear();
    vi.spyOn(os, 'platform').mockReturnValue('win32');
    expect((await init(path.join(dir, 'my app'), { yes: true, directory: 'my app' })).exitCode).toBe(0);
    expect(output()).toContain('Next: cd "my app", then npm install, then');
  });

  it('does not create the directory when cancelling', async () => {
    const target = path.join(dir, 'later');
    answers.engines = clack.CANCEL_SYMBOL;
    expect((await init(target, { directory: 'later' })).exitCode).toBe(0);
    expect(existsSync(target)).toBe(false);
  });

  it('rejects a directory argument that names a file', async () => {
    writeFileSync(path.join(dir, 'notes.txt'), '');
    expect((await init(path.join(dir, 'notes.txt'), { yes: true, directory: 'notes.txt' })).exitCode).toBe(2);
    expect(output()).toContain('notes.txt is a file, not a directory');
  });

  it.each([
    ['pnpm', ['install', '--no-frozen-lockfile'], { private: true }, { 'pnpm-workspace.yaml': 'packages:\n  - apps/*\n', 'pnpm-lock.yaml': '' }],
    ['yarn', ['install'], { private: true, packageManager: 'yarn@4.5.0', workspaces: ['apps/*'] }, { '.yarnrc.yml': '', 'yarn.lock': '__metadata:\n  version: 8\n' }],
  ] as const)('installs a workspace member with %s, the manager of its workspace root', async (manager, install, rootManifest, rootFiles) => {
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify(rootManifest));
    for (const [name, content] of Object.entries(rootFiles)) writeFileSync(path.join(dir, name), content);
    const project = path.join(dir, 'apps', 'web');
    mkdirSync(project, { recursive: true });
    writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'web', type: 'module' }));
    expect((await init(project, { yes: true, install: true })).exitCode).toBe(0);
    expect(vi.mocked(spawnSync).mock.calls.map(([command, args]) => [command, args])).toEqual([[manager, ['--version']], [manager, install]]);
    expect(spawnSync).toHaveBeenNthCalledWith(1, manager, ['--version'], { cwd: dir, stdio: 'ignore', shell: process.platform === 'win32' });
    expect(spawnSync).toHaveBeenLastCalledWith(manager, install, {
      cwd: project, env: expect.objectContaining({ YARN_ENABLE_IMMUTABLE_INSTALLS: 'false' }), stdio: 'inherit', shell: process.platform === 'win32',
    });
    expect(output()).toContain(`${manager} test:e2e`);
    expect(output()).not.toContain('was not found');
  });

  it.each([
    ['one level down', 'apps/*', ['apps', 'new']],
    ['two levels down', 'apps/**', ['apps', 'a', 'b']],
  ] as const)('finds the workspace manager from the workspace root for a member folder %s that does not exist yet', async (_case, glob, segments) => {
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ private: true, packageManager: 'pnpm@10.0.0' }));
    writeFileSync(path.join(dir, 'pnpm-workspace.yaml'), `packages: ['${glob}']\n`);
    const project = path.join(dir, ...segments);
    vi.mocked(spawnSync).mockImplementationOnce((_command, _args, options) => {
      expect(existsSync(project)).toBe(false);
      return existsSync(String(options?.cwd)) ? spawnResult(0) : { ...spawnResult(null), error: new Error('spawnSync pnpm ENOENT') };
    });
    expect((await init(project, { yes: true })).exitCode).toBe(0);
    expect(spawnSync).toHaveBeenCalledExactlyOnceWith('pnpm', ['--version'], expect.objectContaining({ cwd: dir }));
    expect(output()).toContain('pnpm test:e2e');
    expect(output()).not.toContain('was not found');
    expect(existsSync(path.join(project, 'package.json'))).toBe(true);
  });

  it('keeps the invoking manager for a workspace member when the workspace manager is missing', async () => {
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ private: true, packageManager: 'pnpm@10.0.0' }));
    writeFileSync(path.join(dir, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n');
    const project = path.join(dir, 'apps', 'web');
    mkdirSync(project, { recursive: true });
    vi.mocked(spawnSync).mockImplementationOnce(() => {
      expect(existsSync(path.join(project, 'package.json'))).toBe(false);
      return { ...spawnResult(null), error: new Error('spawnSync pnpm ENOENT') };
    });
    expect((await init(project, { yes: true, install: true })).exitCode).toBe(0);
    expect(spawnSync).toHaveBeenNthCalledWith(1, 'pnpm', ['--version'], expect.anything());
    expect(spawnSync).toHaveBeenLastCalledWith('npm', ['install'], expect.objectContaining({ cwd: project }));
    expect(spawnSync).toHaveBeenCalledTimes(2);
    expect(output()).toContain('This workspace uses pnpm, which was not found on this machine; continuing with npm');
    expect(output()).toContain('npm run test:e2e');
  });

  it('keeps the scaffold and returns a failure when installation fails', async () => {
    vi.mocked(spawnSync).mockReturnValueOnce(spawnResult(1));
    vi.mocked(clack.confirm).mockResolvedValueOnce(true).mockResolvedValueOnce(true);
    expect((await init(dir)).exitCode).toBe(2);
    expect(existsSync(path.join(dir, 'e2e.config.ts'))).toBe(true);
    expect(output()).toContain('retry with npm install');
  });

  it.each(['e2e.config.ts', 'e2e.config.mjs'])('never overwrites an existing %s or assumes its optional packages', async (config) => {
    writeFileSync(path.join(dir, config), '// custom config\n');
    await init(dir, { yes: true });
    expect(read(config)).toBe('// custom config\n');
    expect(Object.keys(JSON.parse(read('package.json')).devDependencies)).toEqual(['e2e']);
    expect(JSON.parse(read('package.json')).scripts).toEqual({ 'test:e2e': 'e2e run' });
    expect(existsSync(path.join(dir, 'e2e.config.ts'))).toBe(config === 'e2e.config.ts');
    expect(existsSync(path.join(dir, 'tests'))).toBe(false);
    expect(output().includes('No tsconfig.json')).toBe(!config.endsWith('js'));
  });

  it('reconciles new .gitignore entries without replacing existing source files', async () => {
    writeFileSync(path.join(dir, 'e2e.config.ts'), '// custom config\n');
    mkdirSync(path.join(dir, 'tests'));
    writeFileSync(path.join(dir, 'tests/example.e2e.ts'), '// custom test\n');
    const older = 'node_modules/\n.e2e/artifacts/\n.e2e/cache/\n.e2e/sessions/\n.e2e/report.json\n';
    writeFileSync(path.join(dir, '.gitignore'), older);
    await init(dir, { yes: true });
    expect(read('e2e.config.ts')).toBe('// custom config\n');
    expect(read('tests/example.e2e.ts')).toBe('// custom test\n');
    expect(read('.gitignore')).toBe(`${older}.e2e/results/\n.e2e/ai-trace.json\n.e2e/timings.json\n.e2e/junit.xml\n.e2e/summary.md\n.e2e/ctrf.json\n.e2e/logs/\n.e2e/videos/\n`);
    expect(output()).not.toContain('commit-the-replay-cache');
  });

  it('installs the skill where selected, then refreshes only those copies', async () => {
    answers.skills = ['.claude/skills'];
    vi.mocked(clack.confirm).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect((await init(dir)).exitCode).toBe(0);
    expect(clack.multiselect).toHaveBeenCalledTimes(3);
    expect(clack.multiselect).toHaveBeenCalledWith(expect.objectContaining({
      options: [expect.objectContaining({ value: '.agents/skills' }), expect.objectContaining({ value: '.claude/skills' })],
      initialValues: ['.agents/skills', '.claude/skills'],
      required: false,
    }));
    expect(clack.multiselect).toHaveBeenCalledWith(expect.objectContaining({
      options: [expect.objectContaining({ value: '.mcp.json' }), expect.objectContaining({ value: '.cursor/mcp.json' }), expect.objectContaining({ value: '.codex/config.toml' })],
      initialValues: ['.mcp.json', '.cursor/mcp.json', '.codex/config.toml'],
      required: false,
    }));
    expect(read('.mcp.json')).toContain('"e2e"');
    expect(output()).toContain('  - Create .claude/skills/e2e/');
    expect(clack.confirm).toHaveBeenCalledWith(expect.objectContaining({ message: 'Apply these changes?' }));
    expect(existsSync(path.join(dir, '.agents/skills'))).toBe(false);
    expect(output()).toContain('Created .claude/skills/e2e/');
    const skillFile = path.join(dir, '.claude/skills/e2e/SKILL.md');
    const shipped = read('.claude/skills/e2e/SKILL.md');

    writeFileSync(skillFile, 'stale\n');
    stdoutSpy.mockClear();
    expect((await init(dir, { yes: true })).exitCode).toBe(0);
    expect(read('.claude/skills/e2e/SKILL.md')).toBe(shipped);
    expect(existsSync(path.join(dir, '.agents/skills'))).toBe(false);
    expect(clack.multiselect).toHaveBeenCalledTimes(3);
    expect(output()).toContain('Updated .claude/skills/e2e/');
  });

  it('points AGENTS.md and CLAUDE.md at the installed skill, once', async () => {
    writeFileSync(path.join(dir, 'AGENTS.md'), '# Project\n');
    vi.mocked(clack.confirm).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect((await init(dir)).exitCode).toBe(0);
    expect(output()).toContain('  - Update AGENTS.md');
    expect(output()).toContain('  - Create CLAUDE.md');
    expect(output()).toContain('Updated AGENTS.md (e2e skill pointer)');
    expect(output()).toContain('Created CLAUDE.md (e2e skill pointer)');
    const agents = '# Project\n\nEnd-to-end tests use e2e; read .agents/skills/e2e/SKILL.md before writing or running one.\n';
    expect(read('AGENTS.md')).toBe(agents);
    expect(read('CLAUDE.md')).toBe('End-to-end tests use e2e; read .claude/skills/e2e/SKILL.md before writing or running one.\n');

    stdoutSpy.mockClear();
    expect((await init(dir, { yes: true })).exitCode).toBe(0);
    expect(output()).toContain('Nothing to create; project already initialized');
    expect(read('AGENTS.md')).toBe(agents);
  });

  it('adds the pointer on a re-run of a project whose skill is current', async () => {
    writeCopy('.claude/skills');
    expect((await init(dir, { yes: true, mcp: [] })).exitCode).toBe(0);
    expect(existsSync(path.join(dir, 'CLAUDE.md'))).toBe(true);
    rmSync(path.join(dir, 'CLAUDE.md'));
    stdoutSpy.mockClear();
    expect((await init(dir, { yes: true, mcp: [] })).exitCode).toBe(0);
    expect(existsSync(path.join(dir, 'CLAUDE.md'))).toBe(true);
    expect(read('CLAUDE.md')).toContain('.claude/skills/e2e/SKILL.md');
    expect(existsSync(path.join(dir, 'AGENTS.md'))).toBe(false);
    expect(output()).not.toContain('Nothing to create');
  });

  it.skipIf(!symlinks)('leaves a symlinked instructions file alone and names it', async () => {
    writeFileSync(path.join(dir, 'shared.md'), '# Shared\n');
    symlinkSync('shared.md', path.join(dir, 'AGENTS.md'));
    expect((await init(dir, { yes: true, skills: ['.agents/skills'], mcp: [] })).exitCode).toBe(0);
    expect(output()).toMatch(/Symlink, not touching: AGENTS\.md -> .*shared\.md \(e2e skill pointer\)/);
    expect(read('shared.md')).toBe('# Shared\n');
    expect(existsSync(path.join(dir, 'CLAUDE.md'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('prints the line for a read-only file and gives it to the file that imports it', async () => {
    writeFileSync(path.join(dir, 'AGENTS.md'), '# Project\n');
    writeFileSync(path.join(dir, 'CLAUDE.md'), '@AGENTS.md\n');
    chmodSync(path.join(dir, 'AGENTS.md'), 0o444);
    expect((await init(dir, { yes: true, mcp: [] })).exitCode).toBe(0);
    expect(output()).toMatch(/Could not update AGENTS\.md \(EACCES.*\); add the line: End-to-end tests use e2e; read \.agents\/skills\/e2e\/SKILL\.md before writing or running one\.\n/);
    expect(output()).toContain('Updated CLAUDE.md (e2e skill pointer)');
    expect(read('AGENTS.md')).toBe('# Project\n');
    expect(read('CLAUDE.md')).toBe('@AGENTS.md\n\nEnd-to-end tests use e2e; read .claude/skills/e2e/SKILL.md before writing or running one.\n');
  });

  it.skipIf(!symlinks)('points CLAUDE.md at a committed skill link on the run that installs its copy', async () => {
    mkdirSync(path.join(dir, '.claude/skills'), { recursive: true });
    symlinkSync('../../.agents/skills/e2e', path.join(dir, '.claude/skills/e2e'));
    expect((await init(dir, { yes: true, mcp: [] })).exitCode).toBe(0);
    expect(existsSync(path.join(dir, 'CLAUDE.md'))).toBe(true);
    expect(read('CLAUDE.md')).toContain('.claude/skills/e2e/SKILL.md');
    expect(read('AGENTS.md')).toContain('.agents/skills/e2e/SKILL.md');
  });

  describe.skipIf(!symlinks)('with pnpm linking the skill', () => {
    function pnpmLink(location: string, name = 'e2e'): void {
      const target = path.join(dir, 'node_modules', 'e2e', 'skills', 'e2e');
      mkdirSync(target, { recursive: true });
      writeFileSync(path.join(target, 'SKILL.md'), 'installed');
      mkdirSync(path.join(dir, location), { recursive: true });
      symlinkSync(path.relative(path.join(dir, location), target), path.join(dir, location, name), process.platform === 'win32' ? 'junction' : 'dir');
    }

    it('leaves the links alone and asks nothing about them', async () => {
      pnpmLink('.agents/skills');
      pnpmLink('.claude/skills');
      vi.mocked(clack.confirm).mockResolvedValue(true);
      expect((await init(dir, { install: false })).exitCode).toBe(0);
      expect(clack.multiselect).not.toHaveBeenCalledWith(expect.objectContaining({ message: 'Install the e2e skill for coding agents?' }));
      expect(clack.confirm).not.toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('Replace the symlink') }));
      expect(lstatSync(path.join(dir, '.agents/skills/e2e')).isSymbolicLink()).toBe(true);
      expect(read('.agents/skills/e2e/SKILL.md')).toBe('installed');
      expect(output()).toContain('Linked to the installed e2e, not touching: .agents/skills/e2e');
      expect(output()).toContain('Linked to the installed e2e, not touching: .claude/skills/e2e');
      expect(output()).not.toContain('Symlink, not touching');
      expect(output()).not.toContain('Create .agents/skills/e2e/');
    });

    it('writes no copy beside a link pnpm named after the package, which a copy would turn into a second skill', async () => {
      pnpmLink('.agents/skills', 'pnpm-e2e-e2e');
      expect((await init(dir, { yes: true, skills: ['.agents/skills', '.claude/skills'], mcp: [] })).exitCode).toBe(0);
      expect(existsSync(path.join(dir, '.agents/skills/e2e'))).toBe(false);
      expect(existsSync(path.join(dir, '.claude/skills/e2e'))).toBe(false);
      expect(output()).toContain('Not copying the skill into .claude/skills: the package manager links it from the installed e2e in this project; create the folder and install again to link it there');
      expect(output()).not.toContain('Not copying the skill into .agents/skills');
      expect(output()).toContain('Linked to the installed e2e, not touching: .agents/skills/pnpm-e2e-e2e');
    });

    it('does not repair a partial copy beside a pnpm link in the same skill directory', async () => {
      pnpmLink('.claude/skills', 'pnpm-e2e-e2e');
      mkdirSync(path.join(dir, '.claude/skills/e2e'), { recursive: true });
      writeFileSync(path.join(dir, '.claude/skills/e2e/project-notes.md'), 'mine');
      expect((await init(dir, { yes: true, skills: ['.claude/skills'], mcp: [] })).exitCode).toBe(0);
      expect(existsSync(path.join(dir, '.claude/skills/e2e/SKILL.md'))).toBe(false);
      expect(read('.claude/skills/e2e/project-notes.md')).toBe('mine');
      expect(read('.claude/skills/pnpm-e2e-e2e/SKILL.md')).toBe('installed');
      expect(existsSync(path.join(dir, 'CLAUDE.md'))).toBe(false);
    });

    it('repairs a partial member copy when it detects the pnpm link at the workspace root', async () => {
      pnpmLink('.agents/skills');
      writeFileSync(path.join(dir, 'pnpm-workspace.yaml'), 'packages:\n  - app\n');
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'root', private: true }));
      const member = path.join(dir, 'app');
      mkdirSync(path.join(member, '.claude/skills/e2e'), { recursive: true });
      writeFileSync(path.join(member, 'package.json'), JSON.stringify({ name: 'app', private: true }));
      writeFileSync(path.join(member, '.claude/skills/e2e/project-notes.md'), 'mine');
      expect((await init(member, { yes: true, skills: ['.claude/skills'], mcp: [] })).exitCode).toBe(0);
      expect(read('app/.claude/skills/e2e/SKILL.md')).toMatch(/^---\nname: e2e\n/);
      expect(read('app/.claude/skills/e2e/project-notes.md')).toBe('mine');
      expect(read('app/CLAUDE.md')).toContain('.claude/skills/e2e/SKILL.md');
      expect(read('.agents/skills/e2e/SKILL.md')).toBe('installed');
    });

    it('warns about a copy beside a link and still refreshes the copy', async () => {
      writeCopy('.agents/skills', 'stale');
      pnpmLink('.agents/skills', 'pnpm-e2e-e2e');
      expect((await init(dir, { yes: true, mcp: [] })).exitCode).toBe(0);
      expect(read('.agents/skills/e2e/SKILL.md')).toMatch(/^---\nname: e2e\n/);
      expect(output()).toContain(
        'Two e2e skills in .agents/skills: e2e and pnpm-e2e-e2e, the link to the installed e2e; delete .agents/skills/e2e and run pnpm install --force',
      );
    });

    it('writes no copy in a workspace member when pnpm links the skill at the workspace root', async () => {
      pnpmLink('.agents/skills');
      writeFileSync(path.join(dir, 'pnpm-workspace.yaml'), 'packages:\n  - app\n');
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'root', private: true }));
      const member = path.join(dir, 'app');
      mkdirSync(path.join(member, '.agents/skills'), { recursive: true });
      writeFileSync(path.join(member, 'package.json'), JSON.stringify({ name: 'app', private: true }));
      expect((await init(member, { yes: true, skills: ['.agents/skills'], mcp: [] })).exitCode).toBe(0);
      expect(existsSync(path.join(member, '.agents/skills/e2e'))).toBe(false);
      expect(output()).toContain('Not copying the skill into .agents/skills: the package manager links it from the installed e2e at the workspace root, in ../.agents/skills/e2e');
    });
  });

  it('removes a file an earlier e2e shipped and this one does not, and keeps the user\'s own', async () => {
    writeCopy('.agents/skills');
    mkdirSync(path.join(dir, '.agents/skills/e2e/references'), { recursive: true });
    writeFileSync(path.join(dir, '.agents/skills/e2e/references/explore.md'), 'old topic\n');
    writeFileSync(path.join(dir, '.agents/skills/e2e/references/notes.md'), 'mine\n');
    expect((await init(dir, { yes: true, skills: ['.agents/skills'], mcp: [] })).exitCode).toBe(0);
    expect(existsSync(path.join(dir, '.agents/skills/e2e/references/explore.md'))).toBe(false);
    expect(read('.agents/skills/e2e/references/notes.md')).toBe('mine\n');
    expect(output()).toContain('Updated .agents/skills/e2e/ (1 file; removed references/explore.md)');
  });

  it('repairs a damaged copy without asking and leaves other locations alone', async () => {
    mkdirSync(path.join(dir, '.agents/skills/e2e/references'), { recursive: true });
    writeFileSync(path.join(dir, '.agents/skills/e2e/references/setup.md'), 'stale\n');
    expect((await init(dir, { yes: true })).exitCode).toBe(0);
    expect(read('.agents/skills/e2e/SKILL.md')).toMatch(/^---\nname: e2e\n/);
    expect(existsSync(path.join(dir, '.agents/skills/e2e/references/setup.md'))).toBe(false);
    expect(existsSync(path.join(dir, '.claude'))).toBe(false);
    expect(clack.multiselect).not.toHaveBeenCalled();
    expect(output()).toContain('Updated .agents/skills/e2e/');
  });

  it.skipIf(!symlinks)('links .claude/skills/e2e to the copy in .agents/skills when both are chosen, and a second run has nothing to do', async () => {
    vi.mocked(clack.confirm).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect((await init(dir)).exitCode).toBe(0);
    expect(output()).toContain('  - Create .agents/skills/e2e/\n');
    expect(output()).toContain('  - Link .claude/skills/e2e -> ../../.agents/skills/e2e\n');
    expect(output()).toContain('  - Create .mcp.json\n');
    expect(clack.confirm).toHaveBeenNthCalledWith(1, expect.objectContaining({ message: 'Apply these changes?' }));
    const link = path.join(dir, '.claude/skills/e2e');
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe('../../.agents/skills/e2e');
    expect(realpathSync(link)).toBe(realpathSync(path.join(dir, '.agents/skills/e2e')));
    expect(read('.claude/skills/e2e/SKILL.md')).toBe(read('.agents/skills/e2e/SKILL.md'));
    expect(output()).toContain('Created .agents/skills/e2e/');
    expect(output()).toContain('Linked .claude/skills/e2e -> ../../.agents/skills/e2e');
    expect(output()).not.toContain('(replaced');

    stdoutSpy.mockClear();
    expect((await init(dir, { yes: true })).result).toBe('already-initialized');
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(output()).not.toContain('Linked');
  });

  it.skipIf(!symlinks)('replaces an earlier copy in .claude/skills with the link when it holds only shipped files', async () => {
    writeCopy('.agents/skills');
    writeCopy('.claude/skills', 'stale\n');
    vi.mocked(clack.confirm).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect((await init(dir)).exitCode).toBe(0);
    expect(clack.multiselect).not.toHaveBeenCalledWith(expect.objectContaining({ message: 'Install the e2e skill for coding agents?' }));
    expect(output()).toContain('  - Link .claude/skills/e2e -> ../../.agents/skills/e2e (replacing the copy)\n');
    expect(clack.confirm).toHaveBeenNthCalledWith(1, expect.objectContaining({ message: 'Apply these changes?' }));
    const link = path.join(dir, '.claude/skills/e2e');
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe('../../.agents/skills/e2e');
    expect(read('.claude/skills/e2e/SKILL.md')).toMatch(/^---\nname: e2e\n/);
    expect(output()).toContain('Linked .claude/skills/e2e -> ../../.agents/skills/e2e (replaced the copy)');
    expect(output()).not.toContain('Updated .agents/skills/e2e/');
  });

  it('keeps an earlier copy in .claude/skills that holds other files, and refreshes it', async () => {
    writeCopy('.agents/skills');
    writeCopy('.claude/skills', 'stale\n');
    writeFileSync(path.join(dir, '.claude/skills/e2e/notes.md'), 'mine\n');
    expect((await init(dir, { yes: true })).exitCode).toBe(0);
    expect(lstatSync(path.join(dir, '.claude/skills/e2e')).isDirectory()).toBe(true);
    expect(read('.claude/skills/e2e/notes.md')).toBe('mine\n');
    expect(read('.claude/skills/e2e/SKILL.md')).toMatch(/^---\nname: e2e\n/);
    expect(output()).toContain('Updated .claude/skills/e2e/');
    expect(output()).not.toContain('Linked');
  });

  it.skipIf(!symlinks)('keeps an earlier copy in .claude/skills whose SKILL.md is a symlink, and leaves that link alone', async () => {
    writeCopy('.agents/skills');
    writeCopy('.claude/skills');
    const mine = path.join(dir, 'mine.md');
    writeFileSync(mine, 'mine\n');
    const linked = path.join(dir, '.claude/skills/e2e/SKILL.md');
    rmSync(linked);
    symlinkSync(path.join('..', '..', '..', 'mine.md'), linked);
    expect((await init(dir, { yes: true })).exitCode).toBe(0);
    expect(output()).toContain(`Symlink, not touching: .claude/skills/e2e/ (.claude/skills/e2e/SKILL.md -> ${realpathSync(mine)})`);
    expect(output()).not.toContain('Linked');
    expect(lstatSync(path.join(dir, '.claude/skills/e2e')).isDirectory()).toBe(true);
    expect(lstatSync(linked).isSymbolicLink()).toBe(true);
    expect(read('mine.md')).toBe('mine\n');
  });

  it.skipIf(!symlinks)('needs no link when .claude/skills already leads to .agents/skills', async () => {
    mkdirSync(path.join(dir, '.agents/skills'), { recursive: true });
    mkdirSync(path.join(dir, '.claude'));
    symlinkSync(path.join('..', '.agents', 'skills'), path.join(dir, '.claude/skills'), 'dir');
    expect((await init(dir, { yes: true })).exitCode).toBe(0);
    expect(read('.agents/skills/e2e/SKILL.md')).toMatch(/^---\nname: e2e\n/);
    expect(readdirSync(path.join(dir, '.agents/skills'))).toEqual(['e2e']);
    expect(lstatSync(path.join(dir, '.agents/skills/e2e')).isDirectory()).toBe(true);
    expect(lstatSync(path.join(dir, '.claude/skills')).isSymbolicLink()).toBe(true);
    expect(output()).toContain('Created .agents/skills/e2e/');
    expect(output()).not.toContain('Linked');
    expect(output()).not.toContain('not touching');
  });

  it('fails before any prompt or write when the package lacks its skill files', async () => {
    vi.mocked(readSkillFiles).mockReturnValueOnce([]);
    expect((await init(dir)).exitCode).toBe(2);
    expect(readdirSync(dir)).toEqual([]);
    expect(clack.select).not.toHaveBeenCalled();
    expect(clack.multiselect).not.toHaveBeenCalled();
    expect(output()).toContain('reinstall e2e');
  });

  it('offers the skill to an initialized project and points at how to install or read it when declined', async () => {
    writeFileSync(path.join(dir, 'e2e.config.ts'), '// custom config\n');
    answers = { engines: ['web'], skills: [], mcp: [] };
    vi.mocked(clack.confirm).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect((await init(dir)).exitCode).toBe(0);
    expect(clack.select).not.toHaveBeenCalled();
    expect(clack.multiselect).toHaveBeenCalledTimes(2);
    expect(existsSync(path.join(dir, '.agents'))).toBe(false);
    expect(existsSync(path.join(dir, '.claude'))).toBe(false);
    expect(existsSync(path.join(dir, '.mcp.json'))).toBe(false);
    expect(output()).toContain('node_modules/e2e/skills/e2e/SKILL.md');
    expect(output()).toContain('e2e init --yes --skills none --mcp .codex/config.toml,.mcp.json,.cursor/mcp.json');
  });

  it('is idempotent', async () => {
    answers.engines = ['web'];
    vi.mocked(clack.select).mockResolvedValueOnce('vercel');
    vi.mocked(clack.confirm).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await init(dir);
    const files = ['package.json', 'e2e.config.ts', 'tests/example.e2e.ts', '.gitignore', '.agents/skills/e2e/SKILL.md'];
    const before = files.map(read);
    stdoutSpy.mockClear();
    await init(dir, { yes: true });
    expect(files.map(read)).toEqual(before);
    expect(output()).toContain('Nothing to create; project already initialized');
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it('is idempotent with both engines and adds no engine-less example beside theirs', async () => {
    expect((await init(dir, { yes: true, engines: ['web', 'mobile'] })).exitCode).toBe(0);
    stdoutSpy.mockClear();
    expect(await init(dir, { yes: true })).toMatchObject({ exitCode: 0, result: 'already-initialized' });
    expect(existsSync(path.join(dir, 'tests/example.e2e.ts'))).toBe(false);
    expect(readdirSync(path.join(dir, 'tests')).toSorted()).toEqual(['e2e-fixtures.ts', 'mobile.e2e.ts', 'web.e2e.ts']);
  });

  it('preserves existing ignores and appends only missing entries', async () => {
    writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\r\n.e2e/artifacts/');
    await init(dir, { yes: true });
    expect(read('.gitignore').startsWith('node_modules/\r\n.e2e/artifacts/\n')).toBe(true);
    expect(read('.gitignore').match(/\.e2e\/artifacts\//g)).toHaveLength(1);
    expect(read('.gitignore')).toContain('.e2e/sessions/');
  });

  it('plans a location outside the project as links, even with no symlink on the way', () => {
    const elsewhere = mkdtempSync(path.join(os.tmpdir(), 'e2e-init-elsewhere-'));
    try {
      const location = path.relative(dir, path.join(elsewhere, 'skills')).split(path.sep).join('/');
      const bundled = readSkillFiles();
      const installs = planSkillInstall(dir, [location], bundled);
      expect(installs).toHaveLength(1);
      expect(installs[0]!.relative).toBe(`${location}/e2e`);
      expect(installs[0]!.existing).toBe(false);
      expect(installs[0]!.obstacles).toEqual([]);
      expect(installs[0]!.links).toEqual(
        bundled.map((file) => ({
          relative: `${location}/e2e/${file.relative}`,
          target: path.join(realpathSync(elsewhere), 'skills', 'e2e', file.relative),
        })),
      );
      expect(existsSync(path.join(elsewhere, 'skills'))).toBe(false);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  describe.skipIf(!symlinks)('a symlinked skill directory', () => {
    function linkSkill(location: string, target: string): void {
      mkdirSync(target, { recursive: true });
      writeFileSync(path.join(target, 'SKILL.md'), 'mine\n');
      mkdirSync(path.join(dir, location), { recursive: true });
      symlinkSync(target, path.join(dir, location, 'e2e'), 'dir');
    }

    function untouched(target: string): void {
      expect(readdirSync(target)).toEqual(['SKILL.md']);
      expect(readFileSync(path.join(target, 'SKILL.md'), 'utf8')).toBe('mine\n');
    }

    it('is left alone under --yes when it points outside the project, and the warning names it', async () => {
      const elsewhere = mkdtempSync(path.join(os.tmpdir(), 'e2e-init-elsewhere-'));
      try {
        const target = path.join(elsewhere, 'e2e');
        linkSkill('.claude/skills', target);
        expect((await init(dir, { yes: true })).exitCode).toBe(0);
        untouched(target);
        expect(lstatSync(path.join(dir, '.claude/skills/e2e')).isSymbolicLink()).toBe(true);
        expect(output()).toContain(`Symlink, not touching: .claude/skills/e2e -> ${realpathSync(target)}`);
        expect(output()).not.toContain('.claude/skills/e2e/ (');
        expect(read('e2e.config.ts')).toContain('targets:');
        expect(JSON.parse(read('.mcp.json'))).toHaveProperty('mcpServers.e2e');
        expect(read('.gitignore')).toContain('.e2e/cache/');
        expect(existsSync(path.join(dir, '.agents'))).toBe(false);
        expect(clack.confirm).not.toHaveBeenCalled();
      } finally {
        rmSync(elsewhere, { recursive: true, force: true });
      }
    });

    it('asks before replacing the link with a copy, declining by default', async () => {
      const elsewhere = mkdtempSync(path.join(os.tmpdir(), 'e2e-init-elsewhere-'));
      try {
        const target = path.join(elsewhere, 'e2e');
        linkSkill('.claude/skills', target);
        const question = {
          message: `Replace the symlink .claude/skills/e2e -> ${realpathSync(target)} with a copy of the skill?`,
          initialValue: false,
        };
        vi.mocked(clack.confirm).mockResolvedValueOnce(false).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
        expect((await init(dir)).exitCode).toBe(0);
        expect(clack.confirm).toHaveBeenCalledTimes(3);
        expect(clack.confirm).toHaveBeenNthCalledWith(1, question);
        expect(lstatSync(path.join(dir, '.claude/skills/e2e')).isSymbolicLink()).toBe(true);
        untouched(target);
        expect(output()).not.toContain('Symlink, not touching');

        stdoutSpy.mockClear();
        vi.mocked(clack.confirm).mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
        expect((await init(dir)).exitCode).toBe(0);
        expect(clack.confirm).toHaveBeenNthCalledWith(4, question);
        expect(output()).toContain('  - Replace .claude/skills/e2e/');
        expect(clack.confirm).toHaveBeenNthCalledWith(5, expect.objectContaining({ message: 'Apply these changes?' }));
        expect(lstatSync(path.join(dir, '.claude/skills/e2e')).isSymbolicLink()).toBe(false);
        expect(read('.claude/skills/e2e/SKILL.md')).toMatch(/^---\nname: e2e\n/);
        expect(read('.claude/skills/e2e/SKILL.md')).toContain('node_modules/e2e/docs/');
        untouched(target);
        expect(output()).toContain('Replaced .claude/skills/e2e/');
      } finally {
        rmSync(elsewhere, { recursive: true, force: true });
      }
    });

    it('is left alone under --yes when it dangles, and the warning names the target as written', async () => {
      mkdirSync(path.join(dir, '.claude/skills'), { recursive: true });
      const link = path.join(dir, '.claude/skills/e2e');
      symlinkSync(path.join('..', '..', 'gone', 'e2e'), link, 'dir');
      expect((await init(dir, { yes: true })).exitCode).toBe(0);
      expect(output()).toContain(`Symlink, not touching: .claude/skills/e2e -> ${path.join(dir, 'gone', 'e2e')}`);
      expect(output()).not.toContain('Broken, not touching');
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(existsSync(link)).toBe(false);
      expect(existsSync(path.join(dir, 'gone'))).toBe(false);
      expect(read('.agents/skills/e2e/SKILL.md')).toMatch(/^---\nname: e2e\n/);
      expect(clack.confirm).not.toHaveBeenCalled();
    });

    it('is replaced with the link when it dangles beside a chosen .agents/skills and the user agrees', async () => {
      mkdirSync(path.join(dir, '.claude/skills'), { recursive: true });
      const link = path.join(dir, '.claude/skills/e2e');
      symlinkSync(path.join('..', '..', 'gone', 'e2e'), link, 'dir');
      vi.mocked(clack.confirm).mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      expect((await init(dir)).exitCode).toBe(0);
      expect(clack.confirm).toHaveBeenNthCalledWith(1, {
        message: `Replace the symlink .claude/skills/e2e -> ${path.join(dir, 'gone', 'e2e')} with a link to ../../.agents/skills/e2e?`,
        initialValue: false,
      });
      expect(output()).toContain('  - Create .agents/skills/e2e/\n');
      expect(output()).toContain('  - Link .claude/skills/e2e -> ../../.agents/skills/e2e (replacing the symlink)\n');
      expect(clack.confirm).toHaveBeenNthCalledWith(2, expect.objectContaining({ message: 'Apply these changes?' }));
      expect(readlinkSync(link)).toBe('../../.agents/skills/e2e');
      expect(read('.claude/skills/e2e/SKILL.md')).toMatch(/^---\nname: e2e\n/);
      expect(read('.claude/skills/e2e/SKILL.md')).toContain('node_modules/e2e/docs/');
      expect(existsSync(path.join(dir, 'gone'))).toBe(false);
      expect(output()).toContain('Linked .claude/skills/e2e -> ../../.agents/skills/e2e (replaced the symlink)');
    });

    it('is left alone under --yes beside a copy in .agents/skills, and the warning names it', async () => {
      const elsewhere = mkdtempSync(path.join(os.tmpdir(), 'e2e-init-elsewhere-'));
      try {
        const target = path.join(elsewhere, 'e2e');
        linkSkill('.claude/skills', target);
        writeCopy('.agents/skills');
        expect((await init(dir, { yes: true })).exitCode).toBe(0);
        expect(output()).toContain(`Symlink, not touching: .claude/skills/e2e -> ${realpathSync(target)}`);
        expect(output()).not.toContain('Linked');
        expect(lstatSync(path.join(dir, '.claude/skills/e2e')).isSymbolicLink()).toBe(true);
        untouched(target);
        expect(clack.confirm).not.toHaveBeenCalled();
      } finally {
        rmSync(elsewhere, { recursive: true, force: true });
      }
    });

    it('gets a copy in .claude/skills when the .agents/skills copy is left alone', async () => {
      const elsewhere = mkdtempSync(path.join(os.tmpdir(), 'e2e-init-elsewhere-'));
      try {
        const target = path.join(elsewhere, 'e2e');
        linkSkill('.agents/skills', target);
        writeCopy('.claude/skills', 'stale\n');
        expect((await init(dir, { yes: true })).exitCode).toBe(0);
        expect(output()).toContain(`Symlink, not touching: .agents/skills/e2e -> ${realpathSync(target)}`);
        expect(lstatSync(path.join(dir, '.claude/skills/e2e')).isDirectory()).toBe(true);
        expect(read('.claude/skills/e2e/SKILL.md')).toMatch(/^---\nname: e2e\n/);
        expect(output()).toContain('Updated .claude/skills/e2e/');
        expect(output()).not.toContain('Linked');
        untouched(target);
      } finally {
        rmSync(elsewhere, { recursive: true, force: true });
      }
    });

    it('is skipped without a question when a parent is the link', async () => {
      const shared = path.join(dir, 'shared');
      const target = path.join(shared, 'e2e');
      mkdirSync(target, { recursive: true });
      writeFileSync(path.join(target, 'SKILL.md'), 'mine\n');
      mkdirSync(path.join(dir, '.claude'));
      symlinkSync(shared, path.join(dir, '.claude/skills'), 'dir');
      vi.mocked(clack.confirm).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      expect((await init(dir)).exitCode).toBe(0);
      expect(clack.confirm).toHaveBeenCalledTimes(2);
      expect(output()).toContain(`Symlink, not touching: .claude/skills/e2e/ (.claude/skills -> ${realpathSync(shared)})`);
      untouched(target);
      expect(lstatSync(path.join(dir, '.claude/skills')).isSymbolicLink()).toBe(true);
    });
  });

  describe('a linked MCP config', () => {
    const dirLink = process.platform === 'win32' ? 'junction' : 'dir';
    const canLinkDir = process.platform === 'win32' || symlinks;

    it.skipIf(!symlinks)('is left alone under --yes, the warning names it, and the target keeps its own servers', async () => {
      const elsewhere = mkdtempSync(path.join(os.tmpdir(), 'e2e-init-elsewhere-'));
      try {
        const target = path.join(elsewhere, 'mcp.json');
        const original = '{"mcpServers":{"figma":{"command":"figma-mcp"}}}\n';
        writeFileSync(target, original);
        symlinkSync(target, path.join(dir, '.mcp.json'), 'file');
        expect((await init(dir, { yes: true })).exitCode).toBe(0);
        expect(output()).toContain(`Symlink, not touching: .mcp.json -> ${realpathSync(target)} (e2e mcp server)`);
        expect(output()).not.toContain('Updated .mcp.json');
        expect(readFileSync(target, 'utf8')).toBe(original);
        expect(lstatSync(path.join(dir, '.mcp.json')).isSymbolicLink()).toBe(true);
        expect(JSON.parse(read('.cursor/mcp.json'))).toHaveProperty('mcpServers.e2e');
      } finally {
        rmSync(elsewhere, { recursive: true, force: true });
      }
    });

    it.skipIf(!canLinkDir)('is left alone when a parent directory is the link, and nothing is written through it', async () => {
      const elsewhere = mkdtempSync(path.join(os.tmpdir(), 'e2e-init-elsewhere-'));
      try {
        symlinkSync(elsewhere, path.join(dir, '.cursor'), dirLink);
        expect((await init(dir, { yes: true })).exitCode).toBe(0);
        expect(output()).toContain(`Symlink, not touching: .cursor -> ${realpathSync(elsewhere)} (e2e mcp server)`);
        expect(readdirSync(elsewhere)).toEqual([]);
        expect(JSON.parse(read('.mcp.json'))).toHaveProperty('mcpServers.e2e');
      } finally {
        rmSync(elsewhere, { recursive: true, force: true });
      }
    });
  });

  describe('in a Next.js app', () => {
    function nextApp(scripts: Record<string, string> = { dev: 'next dev', build: 'next build', start: 'next start' }, extra: object = {}): void {
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
        name: 'my-app',
        private: true,
        scripts,
        dependencies: { next: '16.4.6', react: '19.3.0', 'react-dom': '19.3.0' },
        ...extra,
      }, null, 2));
    }

    it('starts next dev locally and the production build in CI, and asks for no APP_URL', async () => {
      nextApp();
      expect((await init(dir, { yes: true })).exitCode).toBe(0);
      expect(read('e2e.config.ts')).toContain(`// e2e reads CI the same way: unset, '', '0', and 'false' mean a local run.
const ci = !['', '0', 'false'].includes(process.env.CI?.trim().toLowerCase() ?? '');

export default defineConfig({`);
      expect(read('e2e.config.ts')).toContain(`  services: {
    // Next.js: the dev server here, or one you already started on that port.
    // CI serves the production build: run \`npm run build\` before \`e2e run\`.
    app: server(ci
      ? { executable: 'npm', args: ['run', 'start'], port: 3000, host: 'localhost', autoStart: false }
      : { executable: 'npm', args: ['run', 'dev'], port: 3000, host: 'localhost', reuseExisting: true, autoStart: false }),
  },
  targets: [{
    engine: web({ app: { service: 'app' } }),
  }],`);
      expect(read('e2e.config.ts')).toContain("import { defineConfig, server } from 'e2e';");
      expect(read('e2e.config.ts')).not.toContain('APP_URL');
      expect(output()).toContain('Found Next.js: the web target starts npm run dev on http://localhost:3000, and npm run start in CI after npm run build');
      expect(output()).toContain('Next: npm install, then npm run test:e2e');
      expect(output()).not.toContain('APP_URL=');
    });

    it('starts next dev in CI too when start serves on another port', async () => {
      nextApp({ dev: 'next dev -p 3100', build: 'next build', start: 'next start' });
      expect((await init(dir, { yes: true })).exitCode).toBe(0);
      expect(read('e2e.config.ts')).toContain(`    // The runner starts the Next.js dev server, or uses one you already started on that port.
    app: server({ executable: 'npm', args: ['run', 'dev'], port: 3100, host: 'localhost', reuseExisting: true, autoStart: false }),`);
      expect(read('e2e.config.ts')).not.toContain('const ci');
      expect(output()).toContain('Found Next.js: the web target starts npm run dev on http://localhost:3100\n');
    });

    it('keeps the placeholder target and says why when it cannot start the app', async () => {
      nextApp({ build: 'next build', start: 'next start' });
      expect((await init(dir, { yes: true })).exitCode).toBe(0);
      expect(read('e2e.config.ts')).toContain("engine: web({ app: { url: process.env.APP_URL ?? 'http://localhost:3000' } }),");
      expect(output()).toContain("Found Next.js, but package.json has no dev script; set the web engine's app.url, or add a server() service and open it with web({ app: { service } }) in e2e.config.ts, see https://e2e.com/docs/frameworks/nextjs");
      expect(output()).toContain('APP_URL=http://localhost:3000 npm run test:e2e');
    });

    it('leaves a config with no web engine alone', async () => {
      vi.spyOn(os, 'platform').mockReturnValue('linux');
      nextApp();
      expect((await init(dir, { yes: true, engines: ['mobile'] })).exitCode).toBe(0);
      expect(read('e2e.config.ts')).not.toContain('localhost');
      expect(output()).not.toContain('Found Next.js');
    });

    it('builds the app in the CI pipeline before the tests, and says nothing is missing to start it', async () => {
      nextApp();
      expect((await init(dir, { yes: true, ci: 'github-actions' })).exitCode).toBe(0);
      const steps = (parseYaml(read('.github/workflows/e2e.yml')) as { jobs: { web: { steps: { name?: string; run?: string }[] } } }).jobs.web.steps;
      const names = steps.map((step) => step.name);
      expect(steps.find((step) => step.name === 'Build the app')?.run).toBe('npm run build');
      expect(names.indexOf('Build the app')).toBe(names.indexOf('Run e2e') - 1);
      expect(output()).not.toContain('Nothing starts the app in CI');
    });

    it('builds the app in a pipeline added later, when the existing config serves the start script', async () => {
      nextApp(undefined, { devDependencies: { '@e2e-dev/web': '*' } });
      writeFileSync(path.join(dir, 'e2e.config.ts'), `${WEB_SERVER}const ci = process.env.CI === 'true';
const app = server(ci
  ? { executable: 'npm', args: ['run', 'start'], port: 3000 }
  : { executable: 'npm', args: ['run', 'dev'], port: 3000, reuseExisting: true });
export default {
  services: { app },
  targets: [{ engine, needs: { app } }],
};
`);
      expect((await init(dir, { yes: true, ci: 'gitlab' })).exitCode).toBe(0);
      expect((parseYaml(read('.gitlab-ci.yml')) as Record<string, { script: string[] }>)['e2e-web']!.script).toContain('npm run build');
      expect(output()).not.toContain('Found Next.js');
    });
  });

  describe('in a Vite app', () => {
    function viteApp(scripts: Record<string, string> = { dev: 'vite', build: 'tsc -b && vite build', preview: 'vite preview' }): void {
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
        name: 'my-app',
        private: true,
        type: 'module',
        scripts,
        dependencies: { react: '^19.3.1', 'react-dom': '^19.3.1' },
        devDependencies: { '@vitejs/plugin-react': '^6.1.2', vite: '^8.3.6' },
      }, null, 2));
    }

    it('starts the Vite dev server on its port, and asks for no APP_URL', async () => {
      viteApp();
      expect((await init(dir, { yes: true })).exitCode).toBe(0);
      expect(read('e2e.config.ts')).toContain(`  services: {
    // The runner starts the Vite dev server, or uses one you already started on that port.
    app: server({ executable: 'npm', args: ['run', 'dev'], port: 5173, host: 'localhost', reuseExisting: true, autoStart: false }),
  },
  targets: [{
    engine: web({ app: { service: 'app' } }),
  }],`);
      expect(read('e2e.config.ts')).not.toContain('const ci');
      expect(read('e2e.config.ts')).not.toContain('APP_URL');
      expect(output()).toContain('Found Vite: the web target starts npm run dev on http://localhost:5173\n');
      expect(output()).toContain('Next: npm install, then npm run test:e2e');
      expect(output()).not.toContain('APP_URL=');
    });

    it('starts the dev server in CI too, with no build step and nothing missing', async () => {
      viteApp();
      expect((await init(dir, { yes: true, ci: 'github-actions' })).exitCode).toBe(0);
      expect(read('.github/workflows/e2e.yml')).not.toContain('Build the app');
      expect(output()).not.toContain('Nothing starts the app in CI');
    });
  });

  describe('with a CI workflow', () => {
    const workflow = '.github/workflows/e2e.yml';

    it('writes the GitHub Actions workflow with --ci and says what CI still needs', async () => {
      expect(await init(dir, { yes: true, ci: 'github-actions' })).toMatchObject({ exitCode: 0, result: 'scaffolded', ci: 'github-actions' });
      expect(read(workflow)).toContain('run: npx e2e run --reporter list,junit');
      expect(read(workflow)).toContain('AI_GATEWAY_API_KEY: ${{ secrets.AI_GATEWAY_API_KEY }}');
      expect(output()).toContain(`Created ${workflow} (GitHub Actions)`);
      expect(output()).toContain('add it with gh secret set AI_GATEWAY_API_KEY');
      expect(output()).toContain('Nothing starts the app in CI: declare it as a server() service in e2e.config.ts');
    });

    it('writes none under --yes alone, and none over an existing workflow', async () => {
      expect(await init(dir, { yes: true })).toMatchObject({ ci: 'none' });
      expect(existsSync(path.join(dir, workflow))).toBe(false);

      mkdirSync(path.join(dir, '.github', 'workflows'), { recursive: true });
      writeFileSync(path.join(dir, workflow), 'name: mine\n');
      expect(await init(dir, { yes: true, ci: 'github-actions' })).toMatchObject({ result: 'already-initialized' });
      expect(read(workflow)).toBe('name: mine\n');
      expect(output()).toContain(`Exists, not touching: ${workflow}`);
    });

    it('asks with GitHub Actions preselected in a GitHub repository, and not again once the workflow exists', async () => {
      answers.engines = ['web'];
      mkdirSync(path.join(dir, '.github'));
      vi.mocked(clack.select).mockResolvedValueOnce('none').mockResolvedValueOnce('github-actions');
      vi.mocked(clack.confirm).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      expect(await init(dir)).toMatchObject({ exitCode: 0, ci: 'github-actions' });
      expect(clack.select).toHaveBeenLastCalledWith(expect.objectContaining({
        message: 'Add a CI pipeline that runs the tests?',
        initialValue: 'github-actions',
        options: [
          expect.objectContaining({ value: 'github-actions' }),
          expect.objectContaining({ value: 'gitlab' }),
          expect.objectContaining({ value: 'none' }),
        ],
      }));
      expect(output()).toContain(`Create ${workflow}`);
      expect(read(workflow)).not.toContain('env:');

      vi.mocked(clack.select).mockClear();
      expect(await init(dir)).toMatchObject({ result: 'already-initialized', ci: null });
      expect(clack.select).not.toHaveBeenCalled();
    });

    it('preselects none outside a GitHub repository', async () => {
      answers.engines = ['web'];
      vi.mocked(clack.confirm).mockResolvedValueOnce(false);
      await init(dir);
      expect(clack.select).toHaveBeenLastCalledWith(expect.objectContaining({ initialValue: 'none' }));
    });

    it('writes the phone job alone for a mobile-only project', async () => {
      const platform = 'android';
      vi.spyOn(os, 'platform').mockReturnValue('linux');
      expect(await init(dir, { yes: true, engines: ['mobile'], ci: 'github-actions' })).toMatchObject({ exitCode: 0, ci: 'github-actions' });
      const jobs = (parseYaml(read(workflow)) as { jobs: Record<string, unknown> }).jobs;
      expect(Object.keys(jobs)).toEqual([platform]);
      expect(read(workflow)).toContain(`npx e2e run --target ${platform} --workers 1 --reporter list,junit`);
      expect(output()).toContain("The Android job's build step is a placeholder that fails");
      expect(output()).not.toContain('Nothing starts the app in CI');
    });

    it('runs the web and phone targets in their own jobs when the config has both', async () => {
      vi.spyOn(os, 'platform').mockReturnValue('darwin');
      await init(dir, { yes: true, engines: ['web', 'mobile'], ci: 'github-actions' });
      expect(Object.keys((parseYaml(read(workflow)) as { jobs: object }).jobs)).toEqual(['web', 'ios']);
      expect(read(workflow)).toContain('run: npx e2e run --target web --reporter list,junit');
      expect(read(workflow)).toContain('run: npx e2e run --target ios --workers 1 --reporter list,junit');
    });

    it('builds an Expo app in the phone jobs', async () => {
      vi.spyOn(os, 'platform').mockReturnValue('linux');
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { expo: '*' } }));
      await init(dir, { yes: true, engines: ['mobile'], ci: 'github-actions' });
      expect(read(workflow)).toContain('npx expo prebuild --platform android --no-install');
      expect(output()).not.toContain('placeholder');
    });

    it('tells GitLab users the phone jobs need self-managed runners and a device from E2E_DEVICE', async () => {
      vi.spyOn(os, 'platform').mockReturnValue('darwin');
      await init(dir, { yes: true, engines: ['mobile'], ci: 'gitlab' });
      expect(Object.keys(parseYaml(read('.gitlab-ci.yml')) as object)).toEqual(['.e2e-mobile', 'e2e-ios']);
      expect(output()).toContain("GitLab's hosted runners can't run a simulator or an emulator");
      expect(output()).toContain('set device: process.env.E2E_DEVICE in each mobile() target');
    });

    it('asks nothing for a new config whose engines no pipeline runs, whatever package.json still lists', async () => {
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ devDependencies: { '@e2e-dev/web': '*' } }));
      answers.engines = ['electron'];
      vi.mocked(clack.confirm).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      expect(await init(dir, { gateway: 'none', skills: [], mcp: [] })).toMatchObject({ exitCode: 0, ci: null });
      expect(clack.select).not.toHaveBeenCalledWith(expect.objectContaining({ message: 'Add a CI pipeline that runs the tests?' }));
    });

    it('counts an engine an existing project declares as a peer', async () => {
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ peerDependencies: { '@e2e-dev/web': '*' } }));
      writeFileSync(path.join(dir, 'e2e.config.ts'), `${WEB_ENGINE}export default { targets: [{ engine }] };\n`);
      await init(dir, { yes: true, ci: 'github-actions' });
      expect(read(workflow)).toContain('run: npx e2e run --reporter list,junit');
    });

    it('leaves Electron and macOS targets out of the pipeline and says so, and writes none without a web or phone target', async () => {
      expect(await init(dir, { yes: true, engines: ['web', 'electron', 'desktop'], ci: 'github-actions' })).toMatchObject({ exitCode: 0, ci: 'github-actions' });
      expect(read(workflow)).toContain('run: npx e2e run --target web --reporter list,junit');
      expect(read(workflow)).not.toContain('electron');
      expect(read(workflow)).not.toContain('macos');
      expect(output()).toContain('No CI job runs electron: an Electron app needs a display');
      expect(read('tests/desktop.e2e.ts')).toContain("test('Calculator opens', { platforms: ['macos'] }, async ({ app, screen }) => {");
      expect(output()).toContain('No CI job runs macos: a macOS app needs a Mac runner whose CI agent has the Accessibility permission; see https://e2e.com/docs/desktop#set-up');

      const alone = mkdtempSync(path.join(os.tmpdir(), 'e2e-init-desktop-'));
      try {
        expect(await init(alone, { yes: true, engines: ['electron', 'desktop'], ci: 'github-actions' })).toMatchObject({ exitCode: 0, ci: null });
        expect(existsSync(path.join(alone, '.github'))).toBe(false);
        expect(output()).toContain('Ignoring --ci: init writes a pipeline for web, iOS, and Android targets, and the project has none');
      } finally {
        rmSync(alone, { recursive: true, force: true });
      }
    });

    it('writes the workflow at the repository root for a project in a subfolder', async () => {
      const project = path.join(dir, 'e2e');
      mkdirSync(path.join(dir, '.git'), { recursive: true });
      mkdirSync(project);
      writeFileSync(path.join(dir, '.nvmrc'), '24\n');
      expect((await init(project, { yes: true, ci: 'github-actions' })).exitCode).toBe(0);
      expect(existsSync(path.join(project, '.github'))).toBe(false);
      expect(read(workflow)).toContain('        working-directory: e2e\n');
      expect(read(workflow)).toContain('          node-version-file: .nvmrc\n');
      expect(read(workflow)).toContain("hashFiles('e2e/package-lock.json')");
      expect(output()).toContain('Created ../.github/workflows/e2e.yml (GitHub Actions)');
    });

    it('reads the key and the start command from an existing config', async () => {
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ devDependencies: { e2e: '*', '@e2e-dev/web': '*' } }));
      stubPackage('@openrouter/ai-sdk-provider', 'export const openrouter = () => undefined;');
      writeFileSync(path.join(dir, 'e2e.config.ts'), [
        "import { openrouter } from '@openrouter/ai-sdk-provider';",
        WEB_SERVER,
        "const app = server({ executable: 'npm', args: ['run', 'dev'], port: 3100 }); export default { model: openrouter, services: { app }, targets: [{ engine, needs: { app } }] };",
        '',
      ].join('\n'));
      expect((await init(dir, { yes: true, ci: 'github-actions' })).exitCode).toBe(0);
      expect(read(workflow)).toContain('OPENROUTER_API_KEY: ${{ secrets.OPENROUTER_API_KEY }}');
      expect(output()).not.toContain('Nothing starts the app in CI');
    });

    it('writes .gitlab-ci.yml with --ci gitlab and names the CI/CD variable to add', async () => {
      expect(await init(dir, { yes: true, ci: 'gitlab' })).toMatchObject({ exitCode: 0, ci: 'gitlab' });
      expect(read('.gitlab-ci.yml')).toContain('    - npx e2e run --reporter list,junit\n');
      expect(output()).toContain('Created .gitlab-ci.yml (GitLab CI/CD)');
      expect(output()).toContain('glab variable set AI_GATEWAY_API_KEY --masked --hidden --raw');
      expect(await init(dir, { yes: true, ci: 'gitlab' })).toMatchObject({ result: 'already-initialized' });
      expect(output()).toContain('Exists, not touching: .gitlab-ci.yml');
    });

    it('leaves an existing .gitlab-ci.yml alone and writes a file for it to include', async () => {
      writeFileSync(path.join(dir, '.gitlab-ci.yml'), 'build:\n  script: [make]\n');
      await init(dir, { yes: true, ci: 'gitlab' });
      expect(read('.gitlab-ci.yml')).toBe('build:\n  script: [make]\n');
      expect(read('.gitlab/e2e.gitlab-ci.yml')).toMatch(/^e2e-web:\n/mu);
      expect(output()).toContain('.gitlab-ci.yml exists, not touching it; add this to it to run the e2e jobs:');
      expect(output()).toMatch(/include:\n\S*\s+- local: \.gitlab\/e2e\.gitlab-ci\.yml/u);
    });

    it('installs a workspace member at the workspace root with the workspace manager', async () => {
      vi.stubEnv('npm_config_user_agent', 'npm/11.0.0');
      mkdirSync(path.join(dir, '.git'));
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ private: true, packageManager: 'pnpm@10.0.0' }));
      writeFileSync(path.join(dir, 'pnpm-workspace.yaml'), "packages:\n  - 'apps/*'\n");
      writeFileSync(path.join(dir, 'pnpm-lock.yaml'), '');
      const project = path.join(dir, 'apps', 'web');
      mkdirSync(project, { recursive: true });
      expect((await init(project, { yes: true, ci: 'github-actions' })).exitCode).toBe(0);
      expect(read(workflow)).toContain('      - name: Install dependencies\n        run: pnpm install --frozen-lockfile\n        working-directory: .\n');
      expect(read(workflow)).toContain("hashFiles('pnpm-lock.yaml')");
      expect(read(workflow)).toContain('        run: pnpm exec e2e run --reporter list,junit\n');
    });

    it('reads the target names and platforms from an existing config', async () => {
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ devDependencies: { e2e: '*', '@e2e-dev/web': '*', '@e2e-dev/mobile': '*' } }));
      writeFileSync(path.join(dir, 'e2e.config.ts'), [
        `import { defineEngine } from ${JSON.stringify(CORE_ENGINE)};`,
        "const engine = (platform: string) => defineEngine({ name: 'stub', version: '1.0.0', platform, appIdentity: () => 'stub', start: async () => ({ launch: async () => ({ dispose: async () => undefined }), dispose: async () => undefined }) });",
        "export default { targets: [{ name: 'chromium', engine: engine('web') }, { name: 'iphone', engine: engine('ios') }, { name: 'pixel', engine: engine('android') }] };",
        '',
      ].join('\n'));
      await init(dir, { yes: true, ci: 'github-actions' });
      expect(read(workflow)).toContain('run: npx e2e run --target chromium --reporter list,junit');
      expect(read(workflow)).toContain('run: npx e2e run --target iphone --workers 1 --reporter list,junit');
      expect(read(workflow)).toContain('npx e2e run --target pixel --workers 1 --reporter list,junit');
    });

    it('restores the experimental mobile engine a config imports, and writes its pipeline', async () => {
      stubPackage('@e2e-dev/mobile-experimental', [
        `import { defineEngine } from ${JSON.stringify(CORE_ENGINE)};`,
        "export const mobile = ({ platform }) => defineEngine({ name: 'mobile', version: '1.0.0', platform, appIdentity: () => 'stub', start: async () => ({ launch: async () => ({ dispose: async () => undefined }), dispose: async () => undefined }) });",
      ].join('\n'));
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ devDependencies: { e2e: RUNNER_RANGE } }));
      writeFileSync(path.join(dir, 'e2e.config.ts'), "import { mobile } from '@e2e-dev/mobile-experimental';\nexport default { targets: [{ name: 'iphone', engine: mobile({ platform: 'ios' }) }] };\n");
      await init(dir, { yes: true, ci: 'github-actions' });
      expect(JSON.parse(read('package.json')).devDependencies).toEqual({ e2e: RUNNER_RANGE, '@e2e-dev/mobile-experimental': '0.x', '@e2e-dev/core': '0.x' });
      expect(output()).not.toContain('Ignoring --ci');
      expect(read(workflow)).toContain('run: npx e2e run --target iphone --workers 1 --reporter list,junit');
    });

    it('runs every target in one web job when an existing web config does not load, and says why', async () => {
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ devDependencies: { e2e: '*', '@e2e-dev/web': '*' } }));
      writeFileSync(path.join(dir, 'e2e.config.ts'), "import { web } from 'not-installed-engine';\nexport default { targets: [{ engine: web() }] };\n");
      await init(dir, { yes: true, ci: 'github-actions' });
      expect(Object.keys((parseYaml(read(workflow)) as { jobs: object }).jobs)).toEqual(['web']);
      expect(read(workflow)).toContain('run: npx e2e run --reporter list,junit');
      expect(output()).toContain('Could not read the targets of e2e.config.ts');
      expect(output()).toContain('The pipeline runs every target in one web job');
      expect(output()).not.toContain('No web, iOS, or Android target');
    });

    it('names a key the existing config loaded by its marker when it does not load', async () => {
      const key = `gsk-init-${'7c2e9a4f'.repeat(4)}`;
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ devDependencies: { e2e: '*', '@e2e-dev/web': '*' } }));
      writeFileSync(path.join(dir, '.env.init'), `GROQ_API_KEY=${key}\n`);
      writeFileSync(path.join(dir, 'e2e.config.ts'), `process.loadEnvFile(${JSON.stringify(path.join(dir, '.env.init'))});\nthrow new Error('config failed with ' + process.env.GROQ_API_KEY);\n`);
      vi.stubEnv('GROQ_API_KEY', undefined);
      try {
        await init(dir, { yes: true, ci: 'github-actions' });
        expect(output()).toContain('config failed with <secret:GROQ_API_KEY>');
        expect(output()).not.toContain(key.slice(-16));
      } finally {
        delete process.env['GROQ_API_KEY'];
      }
    });

    it('writes the pipeline on a re-run that restores the web engine the config imports', async () => {
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ devDependencies: { e2e: RUNNER_RANGE } }));
      writeFileSync(path.join(dir, 'e2e.config.ts'), "import { web } from '@e2e-dev/web';\nexport default { targets: [{ engine: web() }] };\n");
      await init(dir, { yes: true, ci: 'github-actions' });
      expect(JSON.parse(read('package.json')).devDependencies).toMatchObject({ '@e2e-dev/web': '0.x' });
      expect(output()).not.toContain('Ignoring --ci');
      expect(read(workflow)).toContain('run: npx e2e run --reporter list,junit');
    });

    it('writes no pipeline when an existing mobile config does not load', async () => {
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ devDependencies: { e2e: '*', '@e2e-dev/mobile': '*' } }));
      writeFileSync(path.join(dir, 'e2e.config.ts'), "import { mobile } from 'not-installed-engine';\nexport default { targets: [{ engine: mobile() }] };\n");
      await init(dir, { yes: true, ci: 'github-actions' });
      expect(existsSync(path.join(dir, workflow))).toBe(false);
      expect(output()).toContain('No pipeline: the jobs are split by the config\'s targets');
    });

    it('writes no pipeline when an existing web and Electron config does not load, rather than run that target in the web job', async () => {
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ devDependencies: { e2e: '*', '@e2e-dev/web': '*', '@e2e-dev/electron': '*' } }));
      writeFileSync(path.join(dir, 'e2e.config.ts'), "import { web } from 'not-installed-engine';\nexport default { targets: [{ engine: web() }] };\n");
      await init(dir, { yes: true, ci: 'github-actions' });
      expect(existsSync(path.join(dir, workflow))).toBe(false);
      expect(output()).toContain('No pipeline: the jobs are split by the config\'s targets');
    });

    it('loads an existing config only after the changes are confirmed and the dependencies installed', async () => {
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ devDependencies: { e2e: '*', '@e2e-dev/web': '*' } }));
      writeFileSync(path.join(dir, 'e2e.config.ts'), "import { engine } from 'late-engine';\nexport default { targets: [{ name: 'chromium', engine }] };\n");
      vi.mocked(spawnSync).mockImplementationOnce(() => {
        stubPackage('late-engine', `${WEB_ENGINE}export { engine };`);
        return spawnResult(0);
      });
      await init(dir, { yes: true, ci: 'github-actions', install: true });
      expect(read(workflow)).toContain('run: npx e2e run --reporter list,junit');
      expect(output()).not.toContain('Could not read the targets');

      rmSync(path.join(dir, workflow));
      writeFileSync(path.join(dir, 'e2e.config.ts'), `${WEB_ENGINE}globalThis.configRan = true;\nexport default { targets: [{ engine }] };\n`);
      vi.mocked(clack.confirm).mockResolvedValueOnce(false);
      await init(dir, { ci: 'github-actions', skills: [], mcp: [] });
      expect((globalThis as { configRan?: boolean }).configRan).toBeUndefined();
    });

    it('warns that a model served on this machine is out of the runner\'s reach', async () => {
      await init(dir, { yes: true, gateway: 'openai-compatible', ci: 'gitlab' });
      expect(output()).toContain('The model endpoint is on this machine, so agent steps fail in CI');
      rmSync(path.join(dir, 'e2e.config.ts'));
      rmSync(path.join(dir, '.gitlab-ci.yml'));
      await init(dir, { yes: true, gateway: 'openai-compatible', endpoint: 'https://llm.example/v1', ci: 'gitlab' });
      expect(output().match(/The model endpoint is on this machine/gu)).toHaveLength(1);
    });

    it('reads a loopback endpoint from an existing config too', async () => {
      writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ devDependencies: { e2e: '*', '@e2e-dev/web': '*' } }));
      stubPackage('@ai-sdk/openai-compatible', 'export const createOpenAICompatible = (options) => options;');
      writeFileSync(path.join(dir, 'e2e.config.ts'), [
        "import { createOpenAICompatible } from '@ai-sdk/openai-compatible';",
        "const model = createOpenAICompatible({ name: 'local',",
        "  baseURL: 'http://127.0.0.1:11434/v1',",
        '});',
        WEB_ENGINE,
        "export default { model, targets: [{ engine }] };",
        '',
      ].join('\n'));
      await init(dir, { yes: true, ci: 'gitlab' });
      expect(output()).toContain('The model endpoint is on this machine, so agent steps fail in CI');
    });

    it.skipIf(!symlinks && process.platform !== 'win32')('writes nothing through a symlinked .github folder', async () => {
      const elsewhere = mkdtempSync(path.join(os.tmpdir(), 'e2e-init-elsewhere-'));
      try {
        symlinkSync(elsewhere, path.join(dir, '.github'), process.platform === 'win32' ? 'junction' : 'dir');
        expect(await init(dir, { yes: true, ci: 'github-actions' })).toMatchObject({ exitCode: 0 });
        expect(readdirSync(elsewhere)).toEqual([]);
        expect(output()).toContain(`Symlink, not touching: .github -> ${realpathSync(elsewhere)} (.github/workflows/e2e.yml)`);
      } finally {
        rmSync(elsewhere, { recursive: true, force: true });
      }
    });

    it('warns that a subscription gateway has no key to give CI', async () => {
      await init(dir, { yes: true, gateway: 'chatgpt', ci: 'github-actions' });
      expect(read(workflow)).not.toContain('env:');
      expect(output()).toContain('ChatGPT Plus/Pro subscription signs in on this machine only, so agent steps fail in CI');
    });
  });
});
