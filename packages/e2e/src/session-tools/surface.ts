import path from 'node:path';
import { shellArgument } from '../internal/shell.ts';

/**
 * Gateway-specific phrasing for live sessions. Both `e2e mcp` and `e2e session`
 * drive the same `SessionHost` and tool catalog; only the hints in replies and
 * error messages name the gateway's own commands.
 */

export type SessionGateway = 'mcp' | 'cli';

export const CLI_SKILL_GUIDE = '.agents/skills/e2e/SKILL.md (or .claude/skills/e2e/SKILL.md, or node_modules/e2e/skills/e2e/SKILL.md)';

function buildHints(gateway: SessionGateway) {
  const cli = gateway === 'cli';
  const openName = cli ? 'e2e session open' : 'open_session';
  const closeName = cli ? 'e2e session close' : 'close_session';
  const toolsName = cli ? 'e2e session tools' : 'tools';
  return {
    gateway,
    openName,
    closeName,
    toolsName,
    argName: (name: string) => (cli ? `--${name}` : name),
    reopenHint: cli ? 'run e2e session open again' : 'open_session again',
    servedIn: cli ? 'in e2e session' : 'over MCP',
    callExample: (tool: string) => (cli ? `e2e session call ${tool}` : `call {tool: ${JSON.stringify(tool)}}`),
    toolDetailExample: (tool?: string) => {
      if (cli) return `e2e session tools ${tool ?? '<tool>'}`;
      return tool === undefined ? 'tools {tool}' : `tools {tool: ${JSON.stringify(tool)}}`;
    },
    callSyntax: cli ? 'e2e session call <tool> [args]' : 'call {tool, args}',
    passSession: (id: string) =>
      cli
        ? `Pass --session ${id} to e2e session tools, call, and close.`
        : `Pass session "${id}" to tools, call, and close_session.`,
    passSessionPrompt: cli ? 'pass --session <id> to name one' : 'pass session to name one',
    targetHint: cli ? 'pass --target <name> to e2e session open' : 'pass target to open_session, or start e2e mcp --target <name>',
    maxSessionsFlag: (limit: number) => (cli ? `max ${limit} sessions` : `e2e mcp --max-sessions ${limit}`),
    originConfig: (file: string) =>
      cli
        ? `config ${file}, read with the session daemon's environment.`
        : `config ${file}, read with the e2e mcp server's environment, not your shell's.`,
    originEngine: (pkg: string) =>
      `no config file: one target on ${pkg}, every other setting at its default. e2e run and ${cli ? 'e2e session open --test' : 'open_session {test}'} need an e2e.config.ts (npx e2e init writes one).`,
    writingGuide: cli
      ? `Before you write or edit a test, read the e2e skill: ${CLI_SKILL_GUIDE}.`
      : 'Before you write or edit a test, read the e2e skill: the resource e2e://guide, or .agents/skills/e2e/SKILL.md.',
    closeWhenDone: cli ? 'Run e2e session close when you are done.' : 'Call close_session when you are done.',
    detachHint: `Use ${closeName} to detach. The test stays held until you press Enter in its terminal or run npx e2e run --step next.`,
    closeSessionFirst: (id: string) => (cli ? `e2e session close --session ${id} first` : `close_session ${id} first`),
    closeOneFirst: cli ? 'run e2e session close --session <id> first' : 'close_session one first',
    engineWithConfig: (found: string) =>
      `${cli ? '--engine' : 'engine'} opens a session where there is no config file, and ${found} exists; leave ${cli ? '--engine' : 'engine'} out to open one of its targets, and pass ${cli ? '--path' : 'path'} to open on one page of its app`,
    missingConfigHint: cli
      ? 'pass --engine to e2e session open to open a session without one: --engine @e2e-dev/web --url <app URL>, or --engine \'{"package":"@e2e-dev/mobile","options":{"platform":"ios"}}\' --app \'{"bundleId":"<app>"}\''
      : 'pass engine to open_session to open a session without one: {engine: {package: "@e2e-dev/web", options: {app: {url: "<app URL>"}}}}, or {engine: {package: "@e2e-dev/mobile", options: {platform: "ios", app: {bundleId: "<app>"}}}}',
    nestedConfigHint: (file: string) =>
      cli
        ? `run from ${shellArgument(path.posix.dirname(file))}, or pass --config ${shellArgument(file)} to e2e session open`
        : `pass config: ${JSON.stringify(file)} to open_session`,
    missingAppHint: cli
      ? 'Pass --url <app URL> for a web app, or the engine\'s app option as --app <json>, like --app \'{"bundleId":"<app>"}\''
      : 'Pass it in the engine\'s options, like {engine: {package: "@e2e-dev/web", options: {app: {url: "<app URL>"}}}}',
    rerunTest: (test: string) =>
      cli ? `e2e session close, then e2e session open --test ${JSON.stringify(test)}` : `close_session, then open_session {test: "${test}"}`,
  };
}

export type SessionHints = ReturnType<typeof buildHints>;

const MCP_HINTS = buildHints('mcp');
const CLI_HINTS = buildHints('cli');

export function sessionHints(gateway: SessionGateway): SessionHints {
  return gateway === 'cli' ? CLI_HINTS : MCP_HINTS;
}
