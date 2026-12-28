import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createProject, type FixtureProject } from '../helpers/run-project.ts';

const PACKAGE_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CLI = path.join(PACKAGE_ROOT, 'dist', 'cli', 'bin.js');

const TOKEN = 'user-output-token-42';

const KIOSK = `import { createFakeEngine } from '../../helpers/fake-engine.ts';

export const kiosk = createFakeEngine({
  platform: 'kiosk',
  tree: { ref: { id: 'root', revision: '' }, role: 'root', children: [
    { ref: { id: 'k-1', revision: '' }, role: 'button', name: 'Start order', states: { hidden: false } },
  ] },
});
`;

const CONFIG = `import type { E2EConfig } from 'e2e';
import { defineTool } from 'e2e/agent';
import { z } from 'zod';
import { kiosk } from './kiosk.ts';

const token = '${TOKEN}';

export default {
  targets: [{ name: 'kiosk', engine: kiosk.engine }],
  secrets: { apiToken: token },
  agents: { default: {
    tools: {
      leak: defineTool(
        {
          description: 'Print the token every way user code can.',
          inputSchema: z.object({}),
          execute: async () => {
            console.log(\`tool console.log: \${token}\`);
            process.stdout.write(\`tool stdout split: \${token.slice(0, 9)}\`);
            process.stdout.write(\`\${token.slice(9)}\\n\`);
            console.error(\`tool console.error: \${token}\`);
            process.stdout.write(\`tool stdout no newline: \${token}\`);
            return 'printed';
          },
        },
        { mutates: false },
      ),
      stray: defineTool(
        {
          description: 'Reject a promise nobody awaits.',
          inputSchema: z.object({}),
          execute: async () => {
            void Promise.reject(new Error(\`stray rejection: \${token}\`));
            return 'rejected';
          },
        },
        { mutates: false },
      ),
    },
  } },
} satisfies E2EConfig;
`;

const BROKEN_CONFIG = `console.log('broken config: printed');
throw new Error('config refuses to load');
`;

const DOTENV_KEY = `gsk-mcp-dotenv-${randomBytes(12).toString('hex')}`;

const DOTENV_CONFIG = `process.loadEnvFile('.env');
throw new Error('config failed with ' + process.env.GROQ_API_KEY);
`;

const INVALID_KEY = `gsk-mcp-invalid-${randomBytes(12).toString('hex')}`;

const DOTENV_INVALID_CONFIG = `process.loadEnvFile('invalid.env');
export default { targets: [process.env.MISTRAL_API_KEY] };
`;

interface ToolText {
  readonly text: string;
  readonly isError: boolean;
}

describe('e2e mcp redacts what user code prints', { timeout: 120_000 }, () => {
  let project: FixtureProject;
  let client: Client;
  let stderr = '';
  let stderrEnded: Promise<void>;

  const invoke = async (name: string, args: Record<string, unknown> = {}): Promise<ToolText> => {
    const result = (await client.callTool({ name, arguments: args }, { timeout: 110_000 })) as {
      content: { type: string; text?: string }[];
      isError?: boolean;
    };
    return {
      text: result.content.filter((part) => part.type === 'text').map((part) => part.text ?? '').join('\n'),
      isError: result.isError === true,
    };
  };

  beforeAll(async () => {
    project = createProject({
      'e2e.config.ts': CONFIG,
      'kiosk.ts': KIOSK,
      'broken.config.ts': BROKEN_CONFIG,
      'dotenv.config.ts': DOTENV_CONFIG,
      'dotenv-invalid.config.ts': DOTENV_INVALID_CONFIG,
      'invalid.env': `MISTRAL_API_KEY=${INVALID_KEY}\n`,
      '.env': `GROQ_API_KEY=${DOTENV_KEY}\n`,
    });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [CLI, 'mcp'],
      cwd: project.dir,
      env: Object.fromEntries(Object.entries({ ...(process.env as Record<string, string>), CI: '' }).filter(([name]) => name !== 'GROQ_API_KEY' && name !== 'MISTRAL_API_KEY')),
      stderr: 'pipe',
    });
    transport.stderr!.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    stderrEnded = new Promise((resolve) => transport.stderr!.once('end', resolve));
    client = new Client({ name: 'e2e-mcp-user-output-test', version: '0.0.0' });
    await client.connect(transport);
  }, 60_000);

  afterAll(async () => {
    await client?.close().catch(() => undefined);
    project?.cleanup();
  });

  it('shows what a config printed before it failed to load', async () => {
    const opened = await invoke('open_session', { config: 'broken.config.ts' });
    expect(opened.isError).toBe(true);
    expect(opened.text).toContain('config refuses to load');
    await vi.waitFor(() => expect(stderr).toContain('broken config: printed'));
  });

  it('names a key the config loaded by its marker when the config then fails', async () => {
    const opened = await invoke('open_session', { config: 'dotenv.config.ts' });
    expect(opened.isError).toBe(true);
    expect(opened.text).toContain('config failed with <secret:GROQ_API_KEY>');
    expect(opened.text).not.toContain(DOTENV_KEY.slice(-16));
    expect(stderr).not.toContain(DOTENV_KEY.slice(-16));
  });

  it('names a key the config loaded by its marker when the config check quotes it', async () => {
    const opened = await invoke('open_session', { config: 'dotenv-invalid.config.ts' });
    expect(opened.isError).toBe(true);
    expect(opened.text).toContain('<secret:MISTRAL_API_KEY>');
    expect(opened.text).not.toContain(INVALID_KEY.slice(-16));
    expect(stderr).not.toContain(INVALID_KEY.slice(-16));
  });

  it('keeps the protocol working and redacts a project tool on stdout and stderr', async () => {
    const opened = await invoke('open_session');
    expect(opened.isError, opened.text).toBe(false);
    const leaked = await invoke('call', { tool: 'leak' });
    expect(leaked.isError, leaked.text).toBe(false);
    expect(leaked.text).toBe('printed');
    await vi.waitFor(() => expect(stderr).toContain('tool stdout no newline: <secret:apiToken>'));
    const stray = await invoke('call', { tool: 'stray' });
    expect(stray.text).toBe('rejected');
    await stderrEnded;

    expect(stderr).not.toContain(TOKEN);
    const lines = stderr.split('\n');
    for (const line of [
      'tool console.log: <secret:apiToken>',
      'tool stdout split: <secret:apiToken>',
      'tool console.error: <secret:apiToken>',
      'tool stdout no newline: <secret:apiToken>',
      'e2e mcp: [error] uncaught: Error: stray rejection: <secret:apiToken>',
    ]) {
      expect(lines).toContain(line);
    }
  });
});
