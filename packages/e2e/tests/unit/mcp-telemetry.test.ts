/**
 * The `e2e mcp` telemetry wiring against a real server over in-memory
 * streams: a session's event names the client from `initialize` and leaves
 * as soon as the session ends, before the flush at exit, and the protocol
 * stream carries nothing but protocol.
 */

import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { readProjectTelemetry, sessionTelemetry } from '../../src/mcp-command.ts';
import { McpOutput } from '../../src/mcp/output.ts';
import { processSecrets } from '@e2e-dev/core/lib/run/secrecy';
import { serveMcp } from '../../src/mcp/server.ts';
import { EVENT_MCP_SESSION } from '../../src/telemetry/events.ts';
import { Telemetry } from '../../src/telemetry/telemetry.ts';

const temporaries: string[] = [];

afterEach(() => {
  for (const dir of temporaries.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'e2e-mcp-telemetry-'));
  temporaries.push(dir);
  return dir;
}

/** A server on `cwd` that reports its sessions to a debug-mode `Telemetry`, with a client that has initialized. */
async function servedWithTelemetry(cwd: string) {
  const debug: string[] = [];
  const telemetry = new Telemetry({
    version: '1.2.3',
    env: { E2E_TELEMETRY_DEBUG: '1' },
    cwd,
    configDir: tempDir(),
    write: (text) => void debug.push(text),
    projectId: async () => undefined,
  });
  telemetry.session('mcp', []);
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const frames: string[] = [];
  stdout.on('data', (chunk: Buffer) => frames.push(...chunk.toString().split('\n').filter((line) => line !== '')));
  const served = serveMcp({
    cwd,
    headed: false,
    env: {},
    version: '1.2.3',
    stdin,
    stdout,
    log: () => undefined,
    onSessionEnd: sessionTelemetry(telemetry),
  });
  const send = (message: Record<string, unknown>): void => void stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const answered = (id: number): Promise<void> =>
    vi.waitFor(() => expect(frames.some((frame) => (JSON.parse(frame) as { id?: number }).id === id)).toBe(true));
  send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '2.1.0' } } });
  await answered(1);
  send({ method: 'notifications/initialized' });
  const events = () =>
    debug.flatMap((text) => text.split('\n')).filter((line) => line.startsWith('[telemetry] ')).map((line) => JSON.parse(line.slice('[telemetry] '.length)) as { event: string; properties: Record<string, unknown> });
  return { telemetry, stdin, frames, served, send, answered, events };
}

describe('e2e mcp telemetry', () => {
  it('reports standalone and attachment open failures for the client that requested them', async () => {
    const { telemetry, stdin, frames, served, send, events } = await servedWithTelemetry(tempDir());
    send({ id: 2, method: 'tools/call', params: { name: 'open_session', arguments: { config: 'acme/missing.config.ts' } } });

    await vi.waitFor(() => expect(events()).toHaveLength(1));
    const [event] = events();
    expect(event!.event).toBe(EVENT_MCP_SESSION);
    expect(event!.properties).toMatchObject({ client: 'claude-code', client_version: '2.1.0', outcome: 'open-failed', error_code: 'CONFIG_NOT_FOUND', attached: false });
    expect(JSON.stringify(event)).not.toContain('acme');

    send({ id: 3, method: 'tools/call', params: { name: 'open_session', arguments: { attach: 'missing' } } });
    await vi.waitFor(() => expect(events()).toHaveLength(2));
    expect(events()[1]).toMatchObject({
      event: EVENT_MCP_SESSION,
      properties: { client: 'claude-code', outcome: 'open-failed', error_code: 'NO_SESSION', attached: true },
    });

    stdin.end();
    await served;
    await telemetry.flush();
    expect(events().map((item) => item.event)).toEqual([EVENT_MCP_SESSION, EVENT_MCP_SESSION, 'e2e_cli_session']);
    for (const frame of frames) expect(JSON.parse(frame)).toMatchObject({ jsonrpc: '2.0' });
  });

  it('sends nothing more once a session loads a config with telemetry: false', async () => {
    const cwd = tempDir();
    writeFileSync(path.join(cwd, 'e2e.config.mjs'), `import { defineEngine } from ${JSON.stringify(import.meta.resolve('@e2e-dev/core/engine'))};\nexport default { telemetry: false, targets: [{ name: 'web', engine: defineEngine({ name: 'stub', version: '1.0.0', spiVersion: 1, platform: 'web' }) }] };\n`);
    const { telemetry, stdin, served, send, answered, events } = await servedWithTelemetry(cwd);
    // As the CLI's `main` does for every command.
    onTestFinished(telemetry.followConfigs());
    send({ id: 2, method: 'tools/call', params: { name: 'open_session', arguments: { target: 'nowhere' } } });
    await answered(2);
    stdin.end();
    await served;
    await telemetry.flush();
    expect(telemetry.disabledBy).toBe('config');
    expect(events()).toEqual([]);
  });

  it('reads the project config at exit for a server that opened no session', async () => {
    const cwd = tempDir();
    writeFileSync(path.join(cwd, 'e2e.config.mjs'), `import { defineEngine } from ${JSON.stringify(import.meta.resolve('@e2e-dev/core/engine'))};\nexport default { telemetry: false, targets: [{ name: 'web', engine: defineEngine({ name: 'stub', version: '1.0.0', spiVersion: 1, platform: 'web' }) }] };\n`);
    const { telemetry, stdin, served, events } = await servedWithTelemetry(cwd);
    stdin.end();
    await served;
    const printed: string[] = [];
    await readProjectTelemetry({ cwd, config: undefined, loaded: new Set() }, new McpOutput((text) => printed.push(text) > 0, processSecrets), telemetry);
    await telemetry.flush();
    expect(telemetry.disabledBy).toBe('config');
    expect(events()).toEqual([]);
    expect(printed).toEqual([]);
  });

  it('does not load the server config again at exit when a session already did', async () => {
    const cwd = tempDir();
    const marker = path.join(cwd, 'loaded');
    writeFileSync(path.join(cwd, 'e2e.config.mjs'), `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, '');\nexport default { targets: [] };\n`);
    const { telemetry, stdin, served } = await servedWithTelemetry(cwd);
    stdin.end();
    await served;
    await readProjectTelemetry({ cwd, config: undefined, loaded: new Set([path.join(cwd, 'e2e.config.mjs')]) }, new McpOutput(() => true, processSecrets), telemetry);
    expect(existsSync(marker)).toBe(false);
    // Another project's config a session loaded does not stand in for the server's own.
    await readProjectTelemetry({ cwd, config: undefined, loaded: new Set([path.join(tempDir(), 'e2e.config.mjs')]) }, new McpOutput(() => true, processSecrets), telemetry);
    expect(existsSync(marker)).toBe(true);
  });

  it('leaves telemetry on at exit where the config does not load', async () => {
    const cwd = tempDir();
    writeFileSync(path.join(cwd, 'e2e.config.mjs'), "throw new Error('broken');\n");
    const { telemetry, stdin, served, events } = await servedWithTelemetry(cwd);
    stdin.end();
    await served;
    await readProjectTelemetry({ cwd, config: undefined, loaded: new Set() }, new McpOutput(() => true, processSecrets), telemetry);
    await telemetry.flush();
    expect(events().map((event) => event.event)).toEqual(['e2e_cli_session']);
  });
});
