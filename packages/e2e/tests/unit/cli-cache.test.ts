import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FileCacheStore, MAX_CACHE_WIRE_BYTES } from '@e2e-dev/core/lib/cache/store';
import { main } from '../../src/cli/index.ts';
import type { ActionTrace, TraceProvenance } from '@e2e-dev/core/lib/cache/trace';

let root: string;
let stdoutSpy: ReturnType<typeof vi.spyOn>;
let stderrSpy: ReturnType<typeof vi.spyOn>;

const CACHE_DIR = 'store';

function written(spy: ReturnType<typeof vi.spyOn>): string {
  return stripVTControlCharacters(spy.mock.calls.map((call: readonly unknown[]) => String(call[0])).join(''));
}

function writeConfig(body: string): void {
  writeFileSync(path.join(root, 'e2e.config.ts'), body, 'utf8');
}

const ENGINE = `import { defineEngine } from ${JSON.stringify(import.meta.resolve('@e2e-dev/core/engine'))};\nconst engine = defineEngine({ name: 'stub', version: '1.0.0', platform: 'web', appIdentity: () => 'stub', start: async () => ({ launch: async () => ({ dispose: async () => undefined }), dispose: async () => undefined }) });\n`;

function writeDefaultConfig(): void {
  writeConfig(
    `${ENGINE}export default { targets: [{ name: 'web', engine }], cache: { dir: ${JSON.stringify(CACHE_DIR)} } };\n`,
  );
}

function trace(recordedFor: TraceProvenance | undefined, actions: number): ActionTrace {
  return {
    actions: Array.from({ length: actions }, (_, index) => ({
      name: 'tap' as const,
      summary: `tap ${index}`,
      target: { role: 'button', name: `Button ${index}` },
    })),
    executor: { name: 'example-agent' },
    ...(recordedFor === undefined ? {} : { recordedFor }),
    summary: 'step passed',
    verify: [{ testId: 'done', check: 'visible' }],
  };
}

function recordingName(slug: string, keyHash: string): string {
  return `${slug}.${keyHash.slice(0, 16)}.replay.yaml`;
}

async function seed(entries: readonly { keyHash: string; trace: ActionTrace }[]): Promise<void> {
  const store = new FileCacheStore({
    directory: path.join(root, CACHE_DIR),
    maxBytes: MAX_CACHE_WIRE_BYTES,
    writable: true,
  });
  for (const entry of entries) await store.write(entry.keyHash, entry.trace);
}

async function invoke(...args: string[]): Promise<void> {
  await main(['node', 'e2e', ...args, '--config', path.join(root, 'e2e.config.ts')]);
}

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'e2e-cache-cli-'));
  writeFileSync(path.join(root, 'package.json'), '{ "type": "module" }\n', 'utf8');
  writeDefaultConfig();
  process.exitCode = undefined;
  stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
  stdoutSpy.mockRestore();
  stderrSpy.mockRestore();
  rmSync(root, { recursive: true, force: true });
  process.exitCode = undefined;
});

describe('e2e cache ls', () => {
  it('prints the provenance, age, step count, and file of every entry', async () => {
    await seed([
      {
        keyHash: 'a'.repeat(64),
        trace: trace({ testId: 'tests/signup.e2e.ts::signs%20up', targetId: 'web', instructionDigest: 'd'.repeat(64) }, 3),
      },
      {
        keyHash: 'b'.repeat(64),
        trace: trace({ testId: 'tests/billing.e2e.ts::upgrades', targetId: 'safari', instructionDigest: 'e'.repeat(64) }, 1),
      },
    ]);
    await invoke('cache', 'ls');
    const lines = written(stdoutSpy).trimEnd().split('\n');
    expect(process.exitCode).toBe(0);
    expect(lines[0]).toMatch(/^TEST +TARGET +AGE +STEPS +FILE$/);
    expect(lines[1]).toMatch(/^tests\/billing\.e2e\.ts::upgrades +safari +<1m +1 +billing-upgrades\.b{16}\.replay\.yaml$/);
    expect(lines[2]).toMatch(/^tests\/signup\.e2e\.ts::signs up +web +<1m +3 +signup-signs-up\.a{16}\.replay\.yaml$/);
  });

  it('marks a recording the action cap cut short', async () => {
    await seed([{ keyHash: 'b'.repeat(64), trace: { ...trace(undefined, 2), truncated: true } }]);
    await invoke('cache', 'ls');
    expect(written(stdoutSpy).trimEnd().split('\n')[1]).toMatch(/ 2 \(truncated\) +step\.b{16}\.replay\.yaml$/);
  });

  it('marks a recording changed by hand', async () => {
    await seed([{ keyHash: 'b'.repeat(64), trace: trace(undefined, 1) }]);
    const file = path.join(root, CACHE_DIR, recordingName('step', 'b'.repeat(64)));
    writeFileSync(file, readFileSync(file, 'utf8').replace('testId: done', 'testId: confirmed'), 'utf8');
    await invoke('cache', 'ls');
    expect(written(stdoutSpy).trimEnd().split('\n')[1]).toMatch(/ step\.b{16}\.replay\.yaml \(edited\)$/);
  });

  it.each([
    { testId: 'tests/中文.e2e.ts::passes', slug: 'passes', padding: 2, asciiPadding: 5 },
    { testId: 'tests/e\u0301.e2e.ts::passes', slug: 'e-passes', padding: 2, asciiPadding: 2 },
    { testId: 'tests/👩‍💻.e2e.ts::passes', slug: 'passes', padding: 2, asciiPadding: 3 },
  ])('aligns columns for $testId by displayed width', async ({ testId, slug, padding, asciiPadding }) => {
    const asciiId = 'tests/a.e2e.ts::passes';
    await seed([
      { keyHash: 'a'.repeat(64), trace: trace({ testId: asciiId, targetId: 'web', instructionDigest: 'd'.repeat(64) }, 1) },
      { keyHash: 'b'.repeat(64), trace: trace({ testId, targetId: 'web', instructionDigest: 'e'.repeat(64) }, 1) },
    ]);
    await invoke('cache', 'ls');
    const lines = written(stdoutSpy).trimEnd().split('\n');
    expect(process.exitCode).toBe(0);
    expect(lines).toHaveLength(3);
    expect(lines.find((line) => line.startsWith(asciiId))).toBe(
      `${asciiId}${' '.repeat(asciiPadding)}web     <1m  1      a-passes.${'a'.repeat(16)}.replay.yaml`,
    );
    expect(lines.find((line) => line.startsWith(testId))).toBe(
      `${testId}${' '.repeat(padding)}web     <1m  1      ${slug}.${'b'.repeat(16)}.replay.yaml`,
    );
  });

  it('reports an empty store instead of failing', async () => {
    await invoke('cache', 'ls');
    expect(written(stdoutSpy)).toContain('no replay cache entries in');
    expect(process.exitCode).toBe(0);
  });

  it('reports the location of invalid YAML without printing the affected line', async () => {
    mkdirSync(path.join(root, CACHE_DIR), { recursive: true });
    const file = recordingName('step', 'c'.repeat(64));
    writeFileSync(path.join(root, CACHE_DIR, file), 'steps: [private recording text', 'utf8');
    await invoke('cache', 'ls');
    expect(written(stdoutSpy)).toContain('no replay cache entries in');
    const warning = written(stderrSpy);
    expect(warning).toContain('1 recording(s)');
    expect(warning).toContain(`${file}: invalid YAML at line 1, column `);
    expect(warning).not.toContain('private recording text');
  });

  it('tells a JSON entry from an earlier release to be recorded again', async () => {
    mkdirSync(path.join(root, CACHE_DIR), { recursive: true });
    writeFileSync(path.join(root, CACHE_DIR, `${'c'.repeat(64)}.json`), '{}', 'utf8');
    await invoke('cache', 'ls');
    expect(written(stderrSpy)).toContain('1 JSON entry');
    expect(written(stderrSpy)).toContain('Record those steps again');
    expect(written(stderrSpy)).not.toContain('cache clear');
  });
});

describe('e2e cache stats', () => {
  it('prints the directory, the entry count, and the size', async () => {
    await seed([
      { keyHash: 'a'.repeat(64), trace: trace(undefined, 1) },
      { keyHash: 'b'.repeat(64), trace: trace(undefined, 1) },
    ]);
    await invoke('cache', 'stats');
    const output = written(stdoutSpy);
    expect(output).toContain(`directory  ${path.join(root, CACHE_DIR)}`);
    expect(output).toContain('entries    2');
    expect(output).toMatch(/size {7}\d+(\.\d)? (B|KiB)/);
  });

  it('reads the directory --cache-dir or E2E_CACHE_DIR names over cache.dir', async () => {
    await invoke('cache', 'stats', '--cache-dir', 'from-flag');
    expect(written(stdoutSpy)).toContain(`directory  ${path.join(root, 'from-flag')}`);
    stdoutSpy.mockClear();
    vi.stubEnv('E2E_CACHE_DIR', 'from-env');
    try {
      await invoke('cache', 'stats');
    } finally {
      vi.unstubAllEnvs();
    }
    expect(written(stdoutSpy)).toContain(`directory  ${path.join(root, 'from-env')}`);
  });
});

describe('e2e cache clear', () => {
  it('removes edited, unreadable, and legacy entries and a crashed writer\u2019s temporary file', async () => {
    await seed([{ keyHash: 'a'.repeat(64), trace: trace(undefined, 1) }]);
    const directory = path.join(root, CACHE_DIR);
    const edited = path.join(directory, recordingName('step', 'a'.repeat(64)));
    writeFileSync(edited, readFileSync(edited, 'utf8').replace('testId: done', 'testId: confirmed'), 'utf8');
    writeFileSync(path.join(directory, recordingName('step', 'c'.repeat(64))), 'torn', 'utf8');
    writeFileSync(path.join(directory, `${'c'.repeat(64)}.json`), '{}', 'utf8');
    writeFileSync(path.join(directory, `${recordingName('step', 'd'.repeat(64))}.0123456789abcdef.tmp`), '', 'utf8');
    await invoke('cache', 'clear');
    expect(written(stdoutSpy)).toContain('cleared 4 file(s), 1 of them edited by hand,');
    expect(readdirSync(root).toSorted()).toEqual(['e2e.config.ts', 'package.json']);
  });

  it('leaves files the runner never wrote, and says so', async () => {
    const directory = path.join(root, CACHE_DIR);
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, 'notes.md'), 'keep me', 'utf8');
    await invoke('cache', 'clear');
    expect(written(stderrSpy)).toContain('notes.md');
    expect(readdirSync(directory).toSorted()).toEqual(['notes.md']);
  });

  it('clears the rest and exits 2 when a file cannot be deleted', async () => {
    await seed([
      { keyHash: 'a'.repeat(64), trace: trace(undefined, 1) },
      { keyHash: 'b'.repeat(64), trace: trace(undefined, 1) },
    ]);
    const stuck = recordingName('step', 'a'.repeat(64));
    const unlink = fs.unlink;
    const denied = vi.spyOn(fs, 'unlink').mockImplementation(async (file) => {
      if (String(file).endsWith(stuck)) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      await unlink(file);
    });
    syncBuiltinESMExports();
    try {
      await invoke('cache', 'clear');
    } finally {
      denied.mockRestore();
      syncBuiltinESMExports();
    }
    expect(written(stdoutSpy)).toContain('cleared 1 file(s)');
    expect(written(stderrSpy)).toContain(`could not be deleted and were left in place: ${stuck} (EACCES)`);
    expect(readdirSync(path.join(root, CACHE_DIR))).toEqual([stuck]);
    expect(process.exitCode).toBe(2);
  });

  it('has nothing to clear when the store was never written', async () => {
    await invoke('cache', 'clear');
    expect(written(stdoutSpy)).toContain('no replay cache entries to clear');
    expect(process.exitCode).toBe(0);
  });
});

describe('e2e cache configuration', () => {
  it.each(['**/*.e2e.ts', 'out/**/*.e2e.ts'])('can inspect a separate cache when %s matches a test under output', async (tests) => {
    writeConfig(`${ENGINE}export default { targets: [{ name: 'web', engine }], tests: '${tests}', output: 'out' };`);
    mkdirSync(path.join(root, 'out', 'results'), { recursive: true });
    writeFileSync(path.join(root, 'out', 'results', 'source.e2e.ts'), '');
    await seed([{ keyHash: 'a'.repeat(64), trace: trace(undefined, 1) }]);
    await invoke('cache', 'stats', '--cache-dir', CACHE_DIR);
    expect(process.exitCode, written(stderrSpy)).toBe(0);
    expect(written(stdoutSpy)).toContain('entries    1');
  });

  it('refuses a custom store it cannot enumerate', async () => {
    writeConfig(
      [
        ENGINE,
        "const store = { writable: false, read: async () => ({ status: 'miss' }), write: async () => undefined };",
        "export default { targets: [{ name: 'web', engine }], cache: { store } };",
        '',
      ].join('\n'),
    );
    await invoke('cache', 'stats');
    expect(written(stderrSpy)).toContain('cache.store replaces the file store');
    expect(process.exitCode).toBe(2);
  });

  it('fails with the config error when the config is missing', async () => {
    rmSync(path.join(root, 'e2e.config.ts'));
    await invoke('cache', 'ls');
    expect(written(stderrSpy)).toContain('config file not found');
    expect(process.exitCode).toBe(2);
  });
});
