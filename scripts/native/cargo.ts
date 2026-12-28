import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { ROOT } from './addons.ts';

interface Cargo {
  readonly file: string;
  readonly prefix: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly toolchain?: string;
}

export function cargo(directory: string): Cargo {
  if (spawnSync('rustup', ['--version'], { stdio: 'ignore' }).error !== undefined) {
    if (spawnSync('cargo', ['--version'], { cwd: directory, stdio: 'ignore' }).error === undefined) return { file: 'cargo', prefix: [], env: process.env };
    throw new Error('a native addon needs Rust to build: install rustup (https://rustup.rs), which installs the toolchain rust-toolchain.toml pins');
  }
  const channel = /^channel\s*=\s*"([^"]+)"/m.exec(readFileSync(path.join(ROOT, 'rust-toolchain.toml'), 'utf8'))?.[1];
  if (channel === undefined) throw new Error('rust-toolchain.toml names no channel');
  if (spawnSync('rustup', ['which', '--toolchain', channel, 'cargo'], { cwd: directory, stdio: 'ignore' }).status !== 0) {
    const { RUSTUP_TOOLCHAIN: _override, ...env } = process.env;
    spawnSync('rustup', ['toolchain', 'install'], { cwd: directory, stdio: 'inherit', env });
  }
  const pinned = spawnSync('rustup', ['which', '--toolchain', channel, 'cargo'], { cwd: directory, encoding: 'utf8' });
  if (pinned.status !== 0) throw new Error('rustup could not install the toolchain rust-toolchain.toml pins');
  const bin = path.dirname(pinned.stdout.trim());
  return { file: 'rustup', prefix: ['run', channel, 'cargo'], env: { ...process.env, PATH: [bin, process.env.PATH].filter(Boolean).join(path.delimiter) }, toolchain: channel };
}
