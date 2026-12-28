import { Writable } from 'node:stream';
import { errorMessage, exitCodeForCategory, classifyError } from '@e2e-dev/core/lib/internal/errors';
import { processSecrets } from '@e2e-dev/core/lib/run/secrecy';
import { serveMcp, type ServeOptions } from './mcp/server.ts';
import { redirectProcessOutput, SessionOutput } from './session/output.ts';
import { guardSessionProcess, readProjectTelemetry } from './session/process.ts';
import { mcpSessionEvent } from './telemetry/events.ts';
import type { Telemetry } from './telemetry/telemetry.ts';

export interface McpCommandOptions {
  config?: string | undefined;
  target?: string | undefined;
  headed?: boolean | undefined;
  maxSessions?: number | undefined;
}

function claimStdio(): { protocol: Writable; output: SessionOutput } {
  const stdout = process.stdout;
  const stderr = process.stderr;
  const writeStdout = stdout.write.bind(stdout) as (chunk: Buffer, callback: (error?: Error | null) => void) => boolean;
  const writeStderr = stderr.write.bind(stderr) as (chunk: string, callback?: () => void) => boolean;
  const output = new SessionOutput(writeStderr, processSecrets);
  redirectProcessOutput(output, { forwardDrain: true });
  const protocol = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      writeStdout(chunk, callback);
    },
  });
  stdout.on('error', (error) => protocol.destroy(error));
  stderr.on('error', () => undefined);
  return { protocol, output };
}

export function sessionTelemetry(telemetry: Telemetry): NonNullable<ServeOptions['onSessionEnd']> {
  return (summary, client) => {
    telemetry.record(mcpSessionEvent(summary, client));
    void telemetry.sendQueued();
  };
}

export async function mcp(version: string, options: McpCommandOptions, telemetry: Telemetry): Promise<number> {
  const { protocol, output } = claimStdio();
  const stop = new AbortController();
  const guard = guardSessionProcess({
    output,
    prefix: 'e2e mcp',
    maxSessions: options.maxSessions,
    onStop: () => stop.abort(),
  });
  try {
    const code = await serveMcp({
      cwd: process.cwd(),
      configPath: options.config,
      target: options.target,
      headed: options.headed === true,
      maxSessions: options.maxSessions,
      env: process.env,
      version,
      stdin: process.stdin,
      stdout: protocol,
      log: (line) => output.log(`e2e mcp: ${line}`),
      output,
      signal: stop.signal,
      onSessionEnd: sessionTelemetry(telemetry),
    });
    await readProjectTelemetry({ cwd: process.cwd(), config: options.config, loaded: guard.loadedConfigs }, telemetry);
    return guard.crashed() ? 1 : code;
  } catch (cause) {
    const error = classifyError(cause);
    output.log(`e2e mcp: ${error.code}: ${processSecrets.redact(errorMessage(cause))}`);
    return exitCodeForCategory(error.category);
  } finally {
    output.end();
    guard.dispose();
  }
}
