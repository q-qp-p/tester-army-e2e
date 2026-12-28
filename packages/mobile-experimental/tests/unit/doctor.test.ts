import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EngineDoctorOptions } from '@e2e-dev/core/engine';
import { defaultStateCommandRunner, type StateCommandRunner } from '../../src/state/runner.ts';
import type { DoctorCheck } from '../../src/wire.ts';
import { Refusal } from '../helpers/fake-driver.ts';
import { harness, PROJECT_ROOT, type Harness, type HarnessOptions } from '../helpers/harness.ts';

const SIMULATOR_UDID = '0F5D8E2A-6B7C-4D3E-9A1B-2C3D4E5F6A7B';

const TOOLCHAIN: DoctorCheck = { name: 'Xcode', status: 'pass', detail: 'Xcode 27.0' };

function doctorHarness(options: HarnessOptions, runner: StateCommandRunner = plutil): Harness {
  const h = harness(options, options.appPath === undefined, runner);
  h.fake.list({ id: SIMULATOR_UDID, name: 'iPhone 17' });
  h.fake.respond('doctor', ([, id]) => {
    const missing = id !== null && id !== SIMULATOR_UDID;
    const device: DoctorCheck = missing
      ? { name: 'device', status: 'fail', detail: 'No iOS device matches.', hint: 'Start or create a simulator.', onDevice: true }
      : { name: 'device', status: 'pass', detail: '1 iOS device available; 1 booted.', hint: 'unused on a pass', onDevice: true };
    return { ok: !missing, checks: [TOOLCHAIN, device] };
  });
  return h;
}

function info(_h: Harness, projectRoot = PROJECT_ROOT): EngineDoctorOptions {
  return { projectRoot, headed: false, signal: new AbortController().signal, onEvent: () => undefined };
}

let dir: string | undefined;
beforeEach(() => {
  vi.stubEnv('E2E_DEVICE', '');
});
afterEach(() => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
  vi.unstubAllEnvs();
});

describe('doctor', () => {
  it('reports the driver\'s checks, with the hint of a check that did not pass', async () => {
    const h = doctorHarness({});
    h.fake.respond('doctor', () => ({
      ok: false,
      checks: [TOOLCHAIN, { name: 'iOS runner', status: 'warn', detail: 'The runner is not built.', hint: 'It builds on the first run.' }],
    }));
    expect(await h.engine.doctor!(info(h))).toEqual([
      { id: 'xcode', status: 'pass', message: 'Xcode 27.0' },
      { id: 'ios-runner', status: 'warn', message: 'The runner is not built. It builds on the first run.' },
    ]);
    expect(h.fake.of('doctor')).toEqual([['ios', null]]);
  });

  it('checks each configured device, machine checks once, and names the one that is not here', async () => {
    const h = doctorHarness({ device: ['Gone', 'iPhone 17'] });
    expect(await h.engine.doctor!(info(h))).toEqual([
      { id: 'device', status: 'fail', message: `no device is named "Gone"; the ios devices here are iPhone 17 (${SIMULATOR_UDID})` },
      { id: 'xcode', status: 'pass', message: 'Xcode 27.0' },
      { id: 'device', status: 'pass', message: '"iPhone 17": 1 iOS device available; 1 booted.' },
    ]);
  });

  it('lists no device when each one it names is apksim\'s, which needs no ADB server', async () => {
    const h = doctorHarness({ platform: 'android', device: ['apksim:demo', 'apksim:other'] });
    h.fake.respond('listDevices', () => {
      throw new Refusal('ENGINE_FAILURE', 'no ADB server answers');
    });
    h.fake.respond('doctor', () => ({ ok: true, checks: [{ name: 'apksim', status: 'pass', detail: 'apksim answers' }] }));
    expect(await h.engine.doctor!(info(h))).toEqual([{ id: 'apksim', status: 'pass', message: 'apksim answers' }]);
  });

  it('checks a named device under the id it is listed with, and under its name when listing fails', async () => {
    const asked = async (options: HarnessOptions, prepare: (h: Harness) => void) => {
      const h = doctorHarness(options);
      prepare(h);
      h.fake.respond('doctor', () => ({ ok: true, checks: [] }));
      const checks = await h.engine.doctor!(info(h));
      return { ids: h.fake.of('doctor').map((args) => (args as [string, string | null])[1]), checks };
    };
    const iphone = await asked({ device: '00008030-001a2b3c0e12802e' }, (h) => h.fake.list({ id: '00008030-001A2B3C0E12802E', name: 'iPhone', kind: 'device' }));
    expect(iphone.ids).toEqual(['00008030-001A2B3C0E12802E']);

    const phones = await asked({ platform: 'android', device: ['emulator-5554', 'Pixel 8'] }, (h) => h.fake.list('emulator-5554', { id: 'R58M12ABCDE', name: 'Pixel 8', kind: 'device' }));
    expect(phones.ids).toEqual(['emulator-5554', 'R58M12ABCDE']);

    const offline = await asked({ platform: 'android', device: 'R58M12ABCDE' }, (h) => h.fake.respond('listDevices', () => {
      throw new Error('adb is missing');
    }));
    expect(offline.ids).toEqual(['R58M12ABCDE']);
    expect(offline.checks).toEqual([{ id: 'devices', status: 'fail', message: expect.stringContaining('adb is missing') }]);
  });

  it('checks the build appPath names instead of an installed app', async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'e2e-mobile-doctor-'));
    writeFileSync(path.join(dir, 'App.app'), '');
    const present = doctorHarness({ appPath: 'App.app', bundleId: 'com.example.app' });
    const checks = await present.engine.doctor!(info(present, dir));
    expect(checks[0]).toEqual({ id: 'app-path', status: 'pass', message: path.join(dir, 'App.app') });

    const missing = doctorHarness({ appPath: 'Missing.app' });
    expect((await missing.engine.doctor!(info(missing, dir)))[0]).toMatchObject({ id: 'app-path', status: 'fail' });
  });

  it('fails when an iOS .app is a device build (iPhoneOS) for a simulator target', async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'e2e-mobile-doctor-'));
    const appDir = writeAppBundle(dir, 'Device.app', infoPlist('com.example.app', ['iPhoneOS']));
    const h = doctorHarness({ appPath: 'Device.app', bundleId: 'com.example.app' });
    const checks = await h.engine.doctor!(info(h, dir));
    expect(checks[0]).toEqual({
      id: 'app-path',
      status: 'fail',
      message: `app.appPath ${appDir} is a device build (iPhoneOS); build for the simulator (-sdk iphonesimulator) or point app.appPath at a Debug-iphonesimulator build`,
    });
  });

  it('fails when CFBundleIdentifier differs from app.bundleId, and passes when app.bundleId is unset', async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'e2e-mobile-doctor-'));
    const appDir = writeAppBundle(dir, 'Mismatch.app', infoPlist('com.example.other', ['iPhoneSimulator']));
    const mismatch = doctorHarness({ appPath: 'Mismatch.app', bundleId: 'com.example.app' });
    expect((await mismatch.engine.doctor!(info(mismatch, dir)))[0]).toEqual({
      id: 'app-path',
      status: 'fail',
      message: `app.appPath ${appDir} has CFBundleIdentifier com.example.other, but app.bundleId is com.example.app`,
    });

    const unpinned = doctorHarness({ appPath: 'Mismatch.app' });
    const unpinnedInfo = info(unpinned, dir);
    expect((await unpinned.engine.doctor!(unpinnedInfo))[0]).toEqual({
      id: 'app-path',
      status: 'pass',
      message: appDir,
    });
  });

  it('skips the iPhoneSimulator platform check for a physical iOS device target', async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'e2e-mobile-doctor-'));
    const appDir = writeAppBundle(dir, 'Phone.app', infoPlist('com.example.app', ['iPhoneOS']));
    const byUdid = doctorHarness({ device: '00008110-001A2B3C4D5E6F70', appPath: 'Phone.app', bundleId: 'com.example.app' });
    byUdid.fake.list({ id: '00008110-001A2B3C4D5E6F70', name: 'iPhone 15', kind: 'device' });
    expect((await byUdid.engine.doctor!(info(byUdid, dir)))[0]).toEqual({
      id: 'app-path',
      status: 'pass',
      message: appDir,
    });
  });

  it('fails when an iOS .app is a simulator build and a target is a phone, and passes it when the target is unknown', async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'e2e-mobile-doctor-'));
    const appDir = writeAppBundle(dir, 'Sim.app', infoPlist('com.example.app', ['iPhoneSimulator']));
    const checked = async (device: string | string[]) => {
      const h = doctorHarness({ device, appPath: 'Sim.app', bundleId: 'com.example.app' });
      h.fake.list({ id: SIMULATOR_UDID, name: 'iPhone 17' }, { id: '00008110-001A2B3C4D5E6F70', name: 'My iPhone', kind: 'device' });
      return (await h.engine.doctor!(info(h, dir)))[0];
    };
    const refused = {
      id: 'app-path',
      status: 'fail',
      message: `app.appPath ${appDir} is a simulator build (iPhoneSimulator); build for the device (-sdk iphoneos) or point app.appPath at a Debug-iphoneos build`,
    };
    expect(await checked('My iPhone')).toEqual(refused);
    expect(await checked(['iPhone 17', 'My iPhone'])).toEqual(refused);
    expect(await checked('iPhone 99')).toEqual({ id: 'app-path', status: 'pass', message: appDir });
  });

  it('checks the device E2E_DEVICE names, and the build for it, over the configured one', async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'e2e-mobile-doctor-'));
    const appDir = writeAppBundle(dir, 'Phone.app', infoPlist('com.example.app', ['iPhoneOS']));
    const phone = '00008110-001A2B3C4D5E6F70';
    vi.stubEnv('E2E_DEVICE', 'My iPhone');
    const h = doctorHarness({ device: 'iPhone 17', appPath: 'Phone.app', bundleId: 'com.example.app' });
    h.fake.list({ id: SIMULATOR_UDID, name: 'iPhone 17' }, { id: phone, name: 'My iPhone', kind: 'device' });
    expect((await h.engine.doctor!(info(h, dir)))[0]).toEqual({ id: 'app-path', status: 'pass', message: appDir });
    expect(h.fake.of('doctor')).toEqual([['ios', phone]]);
  });

  it('handles missing or malformed Info.plist gracefully without crashing doctor', async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'e2e-mobile-doctor-'));
    const missingDir = path.join(dir, 'NoPlist.app');
    mkdirSync(missingDir);
    const missing = doctorHarness({ appPath: 'NoPlist.app', bundleId: 'com.example.app' });
    expect((await missing.engine.doctor!(info(missing, dir)))[0]).toEqual({
      id: 'app-path',
      status: 'pass',
      message: missingDir,
    });

    const badBinDir = writeAppBundle(dir, 'BadBin.app', 'bplist00corrupt');
    const badBin = doctorHarness({ appPath: 'BadBin.app', bundleId: 'com.example.app' });
    expect((await badBin.engine.doctor!(info(badBin, dir)))[0]).toEqual({
      id: 'app-path',
      status: 'pass',
      message: badBinDir,
    });
  });

  it('skips the simulator-platform check when the devices cannot be listed (unknown target kind)', async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'e2e-mobile-doctor-'));
    const appDir = writeAppBundle(dir, 'UnknownTarget.app', infoPlist('com.example.app', ['iPhoneOS']));
    for (const device of ['iPhone 15', undefined]) {
      const h = doctorHarness({ device, appPath: 'UnknownTarget.app', bundleId: 'com.example.app' });
      h.fake.respond('listDevices', () => {
        throw new Error('unavailable');
      });
      expect(await h.engine.doctor!(info(h, dir))).toContainEqual({ id: 'app-path', status: 'pass', message: appDir });
    }
  });

  it('counts a tvOS simulator build as a simulator build, and names the tvOS SDK for a tvOS device build', async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'e2e-mobile-doctor-'));
    const tvSimulator = writeAppBundle(dir, 'TvSim.app', infoPlist('com.example.tv', ['AppleTVSimulator']));
    const sim = doctorHarness({ appPath: 'TvSim.app', bundleId: 'com.example.tv' });
    expect((await sim.engine.doctor!(info(sim, dir)))[0]).toEqual({ id: 'app-path', status: 'pass', message: tvSimulator });

    const tvDevice = writeAppBundle(dir, 'TvDevice.app', infoPlist('com.example.tv', ['AppleTVOS']));
    const device = doctorHarness({ appPath: 'TvDevice.app', bundleId: 'com.example.tv' });
    expect((await device.engine.doctor!(info(device, dir)))[0]).toEqual({
      id: 'app-path',
      status: 'fail',
      message: `app.appPath ${tvDevice} is a device build (AppleTVOS); build for the simulator (-sdk appletvsimulator) or point app.appPath at a Debug-appletvsimulator build`,
    });
  });

  it('skips the simulator-platform check when the booted pool is ambiguous (simulator and physical device)', async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'e2e-mobile-doctor-'));
    const appDir = writeAppBundle(dir, 'Mixed.app', infoPlist('com.example.app', ['iPhoneOS']));
    const mixed = doctorHarness({ appPath: 'Mixed.app', bundleId: 'com.example.app' });
    mixed.fake.list({ id: SIMULATOR_UDID, name: 'iPhone 17' }, { id: '00008110-001A2B3C4D5E6F70', name: 'iPhone 15', kind: 'device' });
    expect((await mixed.engine.doctor!(info(mixed, dir)))[0]).toEqual({ id: 'app-path', status: 'pass', message: appDir });
  });

  it('trusts the build when the configured device is not in the inventory', async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'e2e-mobile-doctor-'));
    const appDir = writeAppBundle(dir, 'Unlisted.app', infoPlist('com.example.app', ['iPhoneOS']));
    const h = doctorHarness({ device: 'iPhone 99', appPath: 'Unlisted.app', bundleId: 'com.example.app' });
    expect((await h.engine.doctor!(info(h, dir)))[0]).toEqual({ id: 'app-path', status: 'pass', message: appDir });
  });

  it('stops when the doctor is cancelled while it reads the inventory', async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'e2e-mobile-doctor-'));
    writeAppBundle(dir, 'Cancelled.app', infoPlist('com.example.app', ['iPhoneOS']));
    const h = doctorHarness({ appPath: 'Cancelled.app', bundleId: 'com.example.app' });
    const controller = new AbortController();
    h.fake.respond('listDevices', () => {
      controller.abort();
      throw new Error('aborted');
    });
    const error = await h.engine.doctor!({ ...info(h, dir), signal: controller.signal }).then(() => undefined, (cause: unknown) => cause);
    expect(error).toMatchObject({ code: 'CANCELLED', message: expect.stringMatching(/^list devices /) });
  });

  it.runIf(process.platform === 'darwin')('reads an XML and a binary Info.plist with the plutil of this Mac', async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'e2e-mobile-doctor-'));
    const appDir = writeAppBundle(dir, 'Device.app', '<plist version="1.0"><dict><key>CFBundleSupportedPlatforms</key><array><string>iPhoneOS</string></array><key>CFBundleName</key><string>Café</string></dict></plist>');
    const checked = async () => {
      const h = doctorHarness({ device: '00008110-001A2B3C4D5E6F70', appPath: 'Device.app', bundleId: 'tea' }, defaultStateCommandRunner);
      h.fake.list({ id: '00008110-001A2B3C4D5E6F70', name: 'iPhone 15', kind: 'device' }, { id: SIMULATOR_UDID, name: 'iPhone 17' });
      const simulator = doctorHarness({ appPath: 'Device.app', bundleId: 'tea' }, defaultStateCommandRunner);
      return [(await h.engine.doctor!(info(h, dir)))[0], (await simulator.engine.doctor!(info(simulator, dir)))[0]];
    };
    const refused = [
      { id: 'app-path', status: 'fail', message: `app.appPath ${appDir} has CFBundleName Café, but app.bundleId is tea` },
      { id: 'app-path', status: 'fail', message: expect.stringContaining('is a device build (iPhoneOS)') },
    ];
    expect(await checked()).toEqual(refused);
    execFileSync('plutil', ['-convert', 'binary1', path.join(appDir, 'Info.plist')]);
    expect(await checked()).toEqual(refused);
  });

  it('compares dotted app.bundleId against CFBundleIdentifier and non-dotted app.bundleId case-insensitively against CFBundleDisplayName ?? CFBundleName', async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'e2e-mobile-doctor-'));
    const named = { ...infoPlist('dev.e2e.examples.swiftui', ['iPhoneSimulator']), CFBundleName: 'HelloApp' };
    const appDir = writeAppBundle(dir, 'SwiftUI.app', { ...named, CFBundleDisplayName: 'With-SwiftUI' });

    const byDisplayName = doctorHarness({ appPath: 'SwiftUI.app', bundleId: '  with-swiftui  ' });
    expect((await byDisplayName.engine.doctor!(info(byDisplayName, dir)))[0]).toEqual({
      id: 'app-path',
      status: 'pass',
      message: appDir,
    });

    const rejectedBundleName = doctorHarness({ appPath: 'SwiftUI.app', bundleId: 'HelloApp' });
    expect((await rejectedBundleName.engine.doctor!(info(rejectedBundleName, dir)))[0]).toEqual({
      id: 'app-path',
      status: 'fail',
      message: `app.appPath ${appDir} has CFBundleDisplayName With-SwiftUI, but app.bundleId is HelloApp`,
    });

    const fallbackDir = writeAppBundle(dir, 'Fallback.APP', named);
    const byBundleName = doctorHarness({ appPath: 'Fallback.APP', bundleId: 'helloapp' });
    expect((await byBundleName.engine.doctor!(info(byBundleName, dir)))[0]).toEqual({
      id: 'app-path',
      status: 'pass',
      message: fallbackDir,
    });
  });

  it('warns that the app was not checked when plutil does not answer for one of its keys', async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'e2e-mobile-doctor-'));
    const appDir = writeAppBundle(dir, 'SwiftUI.app', { ...infoPlist('dev.e2e.examples.swiftui', ['iPhoneSimulator']), CFBundleDisplayName: 'With-SwiftUI', CFBundleName: 'HelloApp' });
    const h = doctorHarness({ appPath: 'SwiftUI.app', bundleId: 'with-swiftui' }, {
      ...plutil,
      execText: async (file, args, options) => {
        if (args.includes('CFBundleDisplayName')) throw new Error('timed out');
        return plutil.execText(file, args, options);
      },
    });
    expect((await h.engine.doctor!(info(h, dir)))[0]).toEqual({
      id: 'app-path',
      status: 'warn',
      message: `app.appPath ${appDir} was not checked against the target: plutil could not read its Info.plist (timed out)`,
    });
  });
});

type InfoPlist = Readonly<Record<string, string | readonly string[]>>;

function writeAppBundle(root: string, name: string, plist: InfoPlist | string): string {
  const appDir = path.join(root, name);
  mkdirSync(appDir, { recursive: true });
  writeFileSync(path.join(appDir, 'Info.plist'), typeof plist === 'string' ? plist : JSON.stringify(plist));
  return appDir;
}

function infoPlist(bundleId: string, platforms: readonly string[]): InfoPlist {
  return { CFBundleIdentifier: bundleId, CFBundleSupportedPlatforms: platforms };
}

const plutil: StateCommandRunner = {
  ...defaultStateCommandRunner,
  hostPlatform: 'darwin',
  execText: async (_file, args) => {
    const [, key, format] = args as [string, string, string];
    try {
      const value = (JSON.parse(readFileSync(args.at(-1)!, 'utf8')) as InfoPlist)[key];
      if (value !== undefined) return { exitCode: 0, stdout: `${format === 'json' ? JSON.stringify(value) : String(value)}\n`, stderr: '' };
    } catch {
    }
    return { exitCode: 1, stdout: 'Could not extract value', stderr: '' };
  },
};
