import type { Readable, Writable } from 'node:stream';
import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { readSkillOverview } from '../cli/skill.ts';
import { errorMessage } from '@e2e-dev/core/lib/internal/errors';
import { processSecrets } from '@e2e-dev/core/lib/run/secrecy';
import { sessionHints } from '../session-tools/surface.ts';
import type { SessionOutput } from '../session/output.ts';
import { createProjectSessionHost } from '../session/process.ts';
import type { McpSessionSummary } from '../session/usage.ts';
import { mcpToolSpecs } from './tools.ts';

export interface McpClient {
  readonly name: string;
  readonly version: string;
}

export interface ServeOptions {
  readonly cwd: string;
  readonly configPath?: string | undefined;
  readonly target?: string | undefined;
  readonly headed: boolean;
  readonly maxSessions?: number | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly version: string;
  readonly stdin: Readable;
  readonly stdout: Writable;
  readonly log: (line: string) => void;
  readonly output?: Pick<SessionOutput, 'duringCall' | 'trackWork'> | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly onSessionEnd?: ((summary: McpSessionSummary, client: McpClient | undefined) => void) | undefined;
}

const INSTRUCTIONS = `e2e is a local-first end-to-end test runner. This server drives an app live: an e2e project's app (its e2e.config.ts), or, with no project, the app open_session names by engine.
To use a desktop app on this computer for the user (open it, click, type, read a result), no project is needed: open_session {engine: {package: "@e2e-dev/desktop", options: {app: {bundleId: "<app>"}}}}. The session reads the app's controls as text, so it needs no screenshot, and in most apps it works in the background, leaving the user's pointer and keyboard free.
open_session returns a session ID and the session's tools. call {tool, args} runs one of those tools; call {tool: "observe"} lists the screen. close_session when done.
Several sessions can be open at once, so each parallel agent can open its own browser or device. Pass the session ID from open_session to tools, call, and close_session.
${sessionHints('mcp').writingGuide} When you write one, write it (tests/*.e2e.ts) while you walk the flow, adding each step to the file as you take it, and run it with npx e2e run tests/x.e2e.ts. To fix a failing test, open_session {test: "tests/x.e2e.ts:12"} runs it in a session and stops on the screen where it failed. Resource e2e://guide holds the guide.`;

type LogLevel = 'info' | 'warning' | 'error';

export async function serveMcp(options: ServeOptions): Promise<number> {
  const server = new McpServer(
    { name: 'e2e', title: 'e2e', version: options.version },
    { capabilities: { logging: {}, tools: {}, resources: {} }, instructions: INSTRUCTIONS },
  );
  let disconnected = false;
  const log = (level: LogLevel, message: string): void => {
    options.log(`[${level}] ${message}`);
    if (!disconnected && server.isConnected()) void server.sendLoggingMessage({ level, logger: 'e2e', data: message }).catch(() => undefined);
  };

  const output = options.output;
  const host = createProjectSessionHost({
    cwd: options.cwd,
    version: options.version,
    gateway: 'mcp',
    configPath: options.configPath,
    defaultTarget: options.target,
    headed: options.headed,
    maxSessions: options.maxSessions,
    env: options.env,
    output,
    log,
    onSessionEnd: (summary) => {
      const client = server.server.getClientVersion();
      options.onSessionEnd?.(summary, client === undefined ? undefined : { name: client.name, version: client.version });
    },
  });

  for (const spec of mcpToolSpecs(host)) {
    server.registerTool(
      spec.name,
      {
        description: spec.description,
        inputSchema: spec.inputSchema,
        annotations: { readOnlyHint: spec.readOnly, openWorldHint: spec.openWorld },
      },
      (args, ctx) => {
        const call = () => spec.call(args, { signal: ctx.mcpReq.signal });
        return output === undefined ? call() : output.duringCall(call);
      },
    );
  }
  registerGuide(server);

  const transport = new StdioServerTransport(options.stdin, options.stdout);
  const closed = new Promise<string>((resolve) => {
    // oxlint-disable-next-line unicorn/prefer-add-event-listener -- the SDK exposes onclose as a callback property
    server.server.onclose = () => resolve('server shutdown');
    options.signal?.addEventListener('abort', () => resolve('server shutdown'), { once: true });
    const gone = (): void => {
      disconnected = true;
      resolve('client disconnected');
    };
    options.stdin.once('end', gone);
    options.stdin.once('error', gone);
    options.stdout.on('error', gone);
  });
  await server.connect(transport);
  log('info', `e2e mcp ${options.version} serving ${options.cwd}`);
  const reason = await closed;
  if (disconnected) options.log('[info] client disconnected; closing every session');
  try {
    const summary = await host.closeAll(reason);
    if (summary !== undefined) options.log(summary);
  } catch (cause) {
    options.log(`session teardown failed: ${processSecrets.redact(errorMessage(cause))}`);
  }
  await server.close().catch((cause: unknown) => options.log(`server close failed: ${processSecrets.redact(errorMessage(cause))}`));
  return 0;
}

function registerGuide(server: McpServer): void {
  server.registerResource(
    'guide',
    'e2e://guide',
    { title: 'e2e guide', description: 'Rules for writing, running, and debugging e2e tests, plus where to read the bundled docs', mimeType: 'text/markdown' },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: 'text/markdown', text: readSkillOverview() ?? 'The skill is not part of this installation.' }] }),
  );
}
