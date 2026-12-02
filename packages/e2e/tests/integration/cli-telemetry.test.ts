/**
 * `e2e telemetry` through the built CLI: the status loads the project config
 * under the same output hold as `e2e run`, so what the config prints while
 * it loads reaches the terminal with its secrets redacted.
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const CLI = fileURLToPath(new URL('../../dist/cli/bin.js', import.meta.url));
const temporaries: string[] = [];

afterEach(() => {
  for (const dir of temporaries.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('e2e telemetry', () => {
  it("redacts the config's secrets from what the config prints while the status loads it", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'e2e-cli-telemetry-'));
    temporaries.push(dir);
    writeFileSync(
      path.join(dir, 'e2e.config.mjs'),
      "console.log('token sk_live_generic_4242');\nexport default { telemetry: false, secrets: { 'stripe-key': 'sk_live_generic_4242' }, targets: [] };\n",
    );
    const result = spawnSync(process.execPath, [CLI, 'telemetry'], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, XDG_CONFIG_HOME: dir, APPDATA: dir, NO_COLOR: '1' },
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('token <secret:stripe-key>');
    expect(result.stdout + result.stderr).not.toContain('sk_live_generic_4242');
  });
});
