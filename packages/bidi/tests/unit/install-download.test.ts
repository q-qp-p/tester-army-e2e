import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { crc32 } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { downloadAndExtract, installDir, installedExecutableIn, type BuildRecord } from '../../src/install/builds.ts';
import { holdInstallLock } from '../../src/install/lock.ts';

const root = mkdtempSync(path.join(tmpdir(), 'e2e-bidi-download-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** What the local server answers, by path. A `hang` body sends its first bytes and never ends. */
const files = new Map<string, Buffer | 'hang'>();
let server: Server;
let origin = '';

beforeAll(async () => {
  server = createServer((request, response) => {
    const body = files.get(request.url ?? '');
    if (body === undefined) {
      response.writeHead(404).end('not found');
      return;
    }
    if (body === 'hang') {
      response.writeHead(200, { 'content-type': 'application/octet-stream' });
      response.write(Buffer.alloc(1024));
      return;
    }
    response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': body.length }).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

/**
 * A zip of stored (uncompressed) entries, each with a Unix mode, written by
 * hand so the test needs no zip tool to build one.
 */
function zip(entries: readonly { readonly name: string; readonly data: Buffer; readonly mode: number }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const { name, data, mode } of entries) {
    const nameBytes = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(((0o100000 | mode) << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

/** A build record for an archive the local server answers at `/<name>`. */
function record(name: string, body: Buffer, overrides: Partial<BuildRecord>): BuildRecord {
  files.set(`/${name}`, body);
  return {
    browser: 'chromium',
    product: 'Test Browser',
    version: '1.0.0',
    platform: 'test',
    url: `${origin}/${name}`,
    sha256: createHash('sha256').update(body).digest('hex'),
    size: body.length,
    archive: 'zip',
    executable: 'browser/bin/browser',
    ...overrides,
  };
}

/** A fresh cache root for one test. */
function cache(name: string): string {
  const dir = path.join(root, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** The names in `dir` other than the install directories and locks: downloads, staging directories, mount points. */
function leftovers(dir: string): string[] {
  return readdirSync(dir).filter((name) => name.startsWith('.download-') || name.startsWith('.staging-') || name.startsWith('.mount-'));
}

const open = () => new AbortController().signal;

describe('downloadAndExtract', () => {
  it('downloads a zip, checks it, unpacks it into place, and writes the marker last', async () => {
    const dir = cache('zip');
    const build = record('browser.zip', zip([{ name: 'browser/bin/browser', data: Buffer.from('#!/bin/sh\necho 1.0.0\n'), mode: 0o755 }]), {});
    const log: string[] = [];
    const executable = await downloadAndExtract(build, dir, { log: (line) => log.push(line), signal: open() });
    expect(executable).toBe(path.join(installDir(dir, build), 'browser', 'bin', 'browser'));
    expect(readFileSync(executable, 'utf8')).toContain('echo 1.0.0');
    if (process.platform !== 'win32') expect(statSync(executable).mode & 0o111).not.toBe(0);
    expect(installedExecutableIn(dir, build)).toBe(executable);
    expect(log).toEqual(['downloading Test Browser 1.0.0 (test)', `installed Test Browser 1.0.0 at ${executable}`]);
    expect(leftovers(dir)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('unpacks a tar.xz', async () => {
    const dir = cache('tar');
    const source = cache('tar-source');
    mkdirSync(path.join(source, 'firefox'));
    writeFileSync(path.join(source, 'firefox', 'firefox'), 'binary', { mode: 0o755 });
    const tarball = path.join(source, 'firefox.tar.xz');
    await promisify(execFile)('tar', ['-cJf', tarball, '-C', source, 'firefox']);
    const build = record('firefox.tar.xz', readFileSync(tarball), { browser: 'firefox', archive: 'tar.xz', executable: 'firefox/firefox' });
    const executable = await downloadAndExtract(build, dir, { log: () => undefined, signal: open() });
    expect(executable).toBe(path.join(installDir(dir, build), 'firefox', 'firefox'));
    expect(installedExecutableIn(dir, build)).toBe(executable);
  });

  it.runIf(process.platform === 'darwin')('copies the app bundle out of a disk image and detaches it', async () => {
    const dir = cache('dmg');
    const source = cache('dmg-source');
    const app = path.join(source, 'image', 'Firefox.app', 'Contents', 'MacOS');
    mkdirSync(app, { recursive: true });
    writeFileSync(path.join(app, 'firefox'), 'binary', { mode: 0o755 });
    const image = path.join(source, 'Firefox.dmg');
    // Asynchronously: a blocked event loop lets the local server drop the client's kept-alive connection.
    await promisify(execFile)('hdiutil', ['create', '-quiet', '-fs', 'HFS+', '-volname', 'Firefox', '-srcfolder', path.join(source, 'image'), '-format', 'UDZO', image]);
    const build = record('Firefox.dmg', readFileSync(image), {
      browser: 'firefox',
      archive: 'dmg',
      executable: 'Firefox.app/Contents/MacOS/firefox',
      bundle: 'Firefox.app',
    });
    const executable = await downloadAndExtract(build, dir, { log: () => undefined, signal: open() });
    expect(readFileSync(executable, 'utf8')).toBe('binary');
    expect(leftovers(dir)).toEqual([]);
    const { stdout } = await promisify(execFile)('hdiutil', ['info']);
    expect(stdout).not.toContain(dir);
  });

  it.runIf(process.platform === 'darwin')('detaches a disk image a killed install left attached', async () => {
    const dir = cache('dmg-left');
    const source = cache('dmg-left-source');
    mkdirSync(path.join(source, 'image'));
    writeFileSync(path.join(source, 'image', 'file'), 'x');
    const image = path.join(source, 'left.dmg');
    await promisify(execFile)('hdiutil', ['create', '-quiet', '-fs', 'HFS+', '-volname', 'Left', '-srcfolder', path.join(source, 'image'), '-format', 'UDZO', image]);
    const build = record('after-kill.zip', zip([{ name: 'browser/bin/browser', data: Buffer.from('fresh'), mode: 0o755 }]), {});
    const mountPoint = path.join(dir, `.mount-${build.browser}-${build.version}-dead`);
    mkdirSync(mountPoint);
    await promisify(execFile)('hdiutil', ['attach', '-nobrowse', '-readonly', '-noautoopen', '-mountpoint', mountPoint, image]);
    try {
      await downloadAndExtract(build, dir, { log: () => undefined, signal: open() });
      expect(leftovers(dir)).toEqual([]);
      const { stdout } = await promisify(execFile)('hdiutil', ['info']);
      expect(stdout).not.toContain(mountPoint);
    } finally {
      await promisify(execFile)('hdiutil', ['detach', mountPoint, '-force']).catch(() => undefined);
    }
  });

  it('rejects an archive whose SHA-256 is not the pinned one, naming both hashes and the URL, and installs nothing', async () => {
    const dir = cache('mismatch');
    const body = zip([{ name: 'browser/bin/browser', data: Buffer.from('tampered'), mode: 0o755 }]);
    const pinned = 'a'.repeat(64);
    const build = record('tampered.zip', body, { sha256: pinned });
    const actual = createHash('sha256').update(body).digest('hex');
    const failure = downloadAndExtract(build, dir, { log: () => undefined, signal: open() });
    await expect(failure).rejects.toMatchObject({ category: 'infrastructure', code: 'BROWSER_INSTALL_FAILED' });
    await expect(failure).rejects.toThrow(new RegExp(`${build.url}.*${actual}.*expected ${pinned}`));
    expect(existsSync(installDir(dir, build))).toBe(false);
    expect(leftovers(dir)).toEqual([]);
  });

  it('rejects an HTTP error with its status', async () => {
    const dir = cache('missing');
    const build = { ...record('present.zip', Buffer.from('x'), {}), url: `${origin}/absent.zip` };
    await expect(downloadAndExtract(build, dir, { log: () => undefined, signal: open() })).rejects.toThrow(/absent\.zip failed: HTTP 404/);
    expect(leftovers(dir)).toEqual([]);
  });

  it('rejects an archive without the executable', async () => {
    const dir = cache('wrong-layout');
    const build = record('other.zip', zip([{ name: 'other/file', data: Buffer.from('x'), mode: 0o644 }]), {});
    await expect(downloadAndExtract(build, dir, { log: () => undefined, signal: open() })).rejects.toThrow(/has no browser\/bin\/browser/);
    expect(existsSync(installDir(dir, build))).toBe(false);
    expect(leftovers(dir)).toEqual([]);
  });

  it('stops a download its signal aborts with CANCELLED and cleans up', async () => {
    const dir = cache('abort');
    files.set('/hang.zip', 'hang');
    const build = { ...record('placeholder.zip', Buffer.from('x'), {}), url: `${origin}/hang.zip` };
    const controller = new AbortController();
    const failure = downloadAndExtract(build, dir, {
      log: () => setTimeout(() => controller.abort(), 100),
      signal: controller.signal,
    });
    await expect(failure).rejects.toMatchObject({ category: 'infrastructure', code: 'CANCELLED' });
    expect(leftovers(dir)).toEqual([]);
  });

  it('replaces an install directory left without its marker', async () => {
    const dir = cache('half');
    const build = record('fresh.zip', zip([{ name: 'browser/bin/browser', data: Buffer.from('fresh'), mode: 0o755 }]), {});
    mkdirSync(path.join(installDir(dir, build), 'browser', 'bin'), { recursive: true });
    writeFileSync(path.join(installDir(dir, build), 'stale'), '');
    writeFileSync(path.join(dir, `.download-${build.browser}-${build.version}-dead.zip`), '');
    expect(installedExecutableIn(dir, build)).toBeUndefined();
    const executable = await downloadAndExtract(build, dir, { log: () => undefined, signal: open() });
    expect(readFileSync(executable, 'utf8')).toBe('fresh');
    expect(existsSync(path.join(installDir(dir, build), 'stale'))).toBe(false);
    expect(leftovers(dir)).toEqual([]);
  });
});

describe('install lock', () => {
  it('makes a second holder wait, saying so once, until the first releases', async () => {
    const lock = path.join(cache('lock'), '.test.lock');
    const release = await holdInstallLock(lock, () => undefined, open());
    let waits = 0;
    let acquired = false;
    const second = holdInstallLock(lock, () => waits++, open()).then((releaseSecond) => {
      acquired = true;
      return releaseSecond;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(acquired).toBe(false);
    expect(waits).toBe(1);
    release();
    (await second)();
    expect(waits).toBe(1);
    expect(existsSync(lock)).toBe(false);
  });

  it('takes over a lock whose holder on this host has exited', async () => {
    const lock = path.join(cache('dead-lock'), '.test.lock');
    const exited = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']).stdout.toString();
    let host = hostname();
    try {
      host = `${host}/${readlinkSync('/proc/self/ns/pid')}`;
    } catch {
      // No pid namespaces here.
    }
    writeFileSync(lock, `${host} ${exited} dead`);
    const release = await holdInstallLock(lock, () => undefined, open());
    expect(readFileSync(lock, 'utf8')).toContain(String(process.pid));
    release();
  });

  it('stops waiting when its signal aborts', async () => {
    const lock = path.join(cache('abort-lock'), '.test.lock');
    const release = await holdInstallLock(lock, () => undefined, open());
    const controller = new AbortController();
    const waiting = holdInstallLock(lock, () => controller.abort(), controller.signal);
    await expect(waiting).rejects.toMatchObject({ code: 'CANCELLED' });
    release();
  });
});
