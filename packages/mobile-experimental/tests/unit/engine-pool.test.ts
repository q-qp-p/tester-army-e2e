import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MobileResource } from '../../src/bindings.ts';
import { surfaceOf } from '../../src/handle.ts';
import { Refusal } from '../helpers/fake-driver.ts';
import { deferred } from '../helpers/engine.ts';
import { cleanup, disposeHarnesses, harness, IOS_TARGET, type Harness } from '../helpers/harness.ts';

beforeEach(() => {
  vi.stubEnv('CI', '');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const driven = (resources: readonly MobileResource[] | undefined): (string | undefined)[] => (resources ?? []).map(({ binding }) => binding.deviceId);

const E17 = { id: 'U-17E', name: 'iPhone 17e' };
const P17 = { id: 'U-17P', name: 'iPhone 17 Pro' };

const HELD_UDID = '6F1C7E2A-8D4B-4F3A-9C1E-2B7D5A9E0F13';

function notices(): { readonly lines: string[]; readonly onEvent: (event: { readonly message: string }) => void } {
  const lines: string[] = [];
  return { lines, onEvent: ({ message }) => lines.push(message) };
}

describe('prepare', () => {
  it('binds one device per slot from a configured pool, held until the run is over, and opens nothing on it', async () => {
    const h = harness({ device: ['iPhone 17e', 'iPhone 17 Pro', 'iPhone Air'] });
    h.fake.list(E17, P17, 'iPhone Air');
    const { lines, onEvent } = notices();
    const { resources, reservedResources, dispose } = await h.prepare({ demand: 2, onEvent });
    expect(resources).toEqual([
      { binding: { deviceId: 'U-17E', device: 'iPhone 17e' }, session: `e2e-run_1-${IOS_TARGET}-0`, receiptDir: expect.any(String) },
      { binding: { deviceId: 'U-17P', device: 'iPhone 17 Pro' }, session: `e2e-run_1-${IOS_TARGET}-1`, receiptDir: resources![0]!.receiptDir },
    ]);
    expect(JSON.parse(JSON.stringify(resources))).toEqual(resources);
    expect(reservedResources).toEqual(['U-17E', 'U-17P']);
    expect(h.fake.methods()).toEqual(['listDevices', 'bootDevice', 'bootDevice']);
    expect(lines).toEqual([
      expect.stringMatching(/^iPhone 17e \(U-17E\) is ready after \d+\.\ds$/),
      expect.stringMatching(/^iPhone 17 Pro \(U-17P\) is ready after \d+\.\ds$/),
      'driving 2 ios device(s); not driving iPhone Air',
    ]);
    await expect(h.prepare({ overrides: { device: 'iPhone 17e' } })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await dispose!(cleanup());
    expect(h.fake.reserved.size).toBe(0);
  });

  it('boots a device that is shut down, and binds the id it has once it runs', async () => {
    const h = harness({ device: 'Pixel_9', platform: 'android' });
    h.fake.list({ id: 'Pixel_9', name: 'Pixel 9', booted: false });
    h.fake.respond('bootDevice', () => ({ id: 'emulator-5556', name: 'Pixel 9', booted: true }));
    const { lines, onEvent } = notices();
    const { resources } = await h.prepare({ onEvent });
    expect(h.fake.of('bootDevice')).toEqual([['android', 'Pixel_9']]);
    expect(driven(resources)).toEqual(['emulator-5556']);
    expect([...h.fake.reserved]).toEqual(['emulator-5556']);
    expect(lines).toEqual(['booting Pixel 9 (Pixel_9)', expect.stringContaining('Pixel 9 (Pixel_9) is ready')]);
  });

  it('chooses an apksim instance only when `device`, a list, or E2E_DEVICE names it', async () => {
    const DEMO = { id: 'apksim:demo', name: 'apksim:demo', kind: 'simulator', backend: 'apksim' } as const;
    const unnamed = harness({ device: undefined, platform: 'android' });
    unnamed.fake.list(DEMO, { id: 'emulator-5554', name: 'Pixel 9' });
    expect(driven((await unnamed.prepare({ demand: 2 })).resources)).toEqual(['emulator-5554']);

    for (const booted of [true, false]) {
      const alone = harness({ device: undefined, platform: 'android' });
      alone.fake.list({ ...DEMO, booted });
      await expect(alone.prepare()).rejects.toMatchObject({ code: 'TEST_SETUP_FAILED', message: expect.stringContaining('set `device` to use apksim:demo') });
      expect(alone.fake.methods()).toEqual(['listDevices']);
    }

    for (const device of ['apksim:demo', ['apksim:demo']]) {
      const named = harness({ device, platform: 'android' });
      expect(driven((await named.prepare()).resources)).toEqual(['apksim:demo']);
      expect(named.fake.methods()).not.toContain('listDevices');
    }
    vi.stubEnv('E2E_DEVICE', 'apksim:demo');
    expect(driven((await harness({ device: undefined, platform: 'android' }).prepare()).resources)).toEqual(['apksim:demo']);
  });

  it('tells apksim instances apart by case, from the device list and from a launch override', async () => {
    const instances = [{ id: 'apksim:demo', name: 'apksim:demo' }, { id: 'apksim:Demo', name: 'apksim:Demo' }, { id: 'emulator-5554', name: 'Pixel' }];
    const pooled = harness({ device: ['apksim:Demo', 'Pixel'], platform: 'android' });
    pooled.fake.list(...instances);
    expect(driven((await pooled.prepare({ demand: 2 })).resources)).toEqual(['apksim:Demo', 'emulator-5554']);

    const h = harness({ device: 'apksim:demo', platform: 'android' });
    h.fake.list(...instances);
    await h.start({ resource: (await h.prepare()).resources![0]! });
    await h.open({ overrides: { device: 'apksim:Demo' } });
    expect(h.surface.boundDevice).toMatchObject({ deviceId: 'apksim:Demo' });
  });

  it('names each slot\'s session after the run, the target, and the slot, or after the `session` option', () => {
    const { pool } = harness().runtime;
    expect(pool.sessionFor('0193a5b2-7c4d-7e8f-9a0b-1c2d3e4f5a6b', 1, 'ios')).toBe(`e2e-0193a5b2_7c4d_7e8f_9a0b_1c2d3e4f5a6b-${IOS_TARGET}-1`);
    expect(pool.sessionFor('run:1/a', 0, 'ios')).toBe(`e2e-run_1_a-${IOS_TARGET}-0`);
    expect(pool.sessionFor('run-1', 0, 'ios')).not.toBe(pool.sessionFor('run-1', 0, 'android'));
    expect(harness({ session: 'qa' }).runtime.pool.sessionFor('run-1', 0, 'ios')).toBe(`qa-run_1-${IOS_TARGET}-0`);
  });

  it('prepares only the requested device for a dedicated launch and excludes it from later targets', async () => {
    vi.stubEnv('E2E_DEVICE', 'iPhone 17e');
    const h = harness();
    h.fake.list(E17, P17);
    const overrides = { device: 'iPhone 17 Pro' };
    const { resources, reservedResources } = await h.prepare({ overrides });
    expect(reservedResources).toEqual(['U-17P']);
    await h.start({ resource: resources![0]! });
    await h.open({ overrides });
    expect(h.surface.boundDevice).toMatchObject({ deviceId: 'U-17P' });
    await expect(h.prepare({ targetName: 'other', overrides, reservedResources: reservedResources! })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(h.fake.of('bootDevice')).toEqual([['ios', 'U-17P']]);
  });

  it('binds the one device E2E_DEVICE names over a configured pool or the booted devices', async () => {
    vi.stubEnv('E2E_DEVICE', 'iPhone 17 Pro');
    for (const configured of [['iPhone 17e', 'iPad Pro 11-inch'], undefined]) {
      const h = harness({ device: configured });
      h.fake.list(E17, P17);
      expect(driven((await h.prepare({ demand: 2 })).resources)).toEqual(['U-17P']);
      await disposeHarnesses();
    }
    vi.stubEnv('E2E_DEVICE', ' ');
    const blank = harness({ device: 'iPhone 17e' });
    blank.fake.list(E17, P17);
    expect(driven((await blank.prepare()).resources)).toEqual(['U-17E']);
  });

  it('discovers every booted device of the platform when no device is named, and binds as many as there are', async () => {
    const h = harness({ device: undefined });
    h.fake.list({ name: 'iPhone 17 Pro Max', booted: false }, E17, P17, { name: 'iPhone 15', kind: 'device', booted: false });
    const { resources } = await h.prepare({ demand: 4 });
    expect(h.fake.of('listDevices')).toEqual(['ios']);
    expect(driven(resources)).toEqual(['U-17E', 'U-17P']);
  });

  it('with nothing booted boots the phone on the newest OS, before a tablet or a TV', async () => {
    const h = harness({ device: undefined });
    h.fake.list(
      { name: 'Apple TV 4K', kind: 'tv', osVersion: '27.0', booted: false },
      { name: 'iPad Air', osVersion: '27.0', booted: false },
      { name: 'iPhone 16', osVersion: '9.3', booted: false },
      { name: 'iPhone 17', osVersion: '26.2', booted: false },
    );
    expect(driven((await h.prepare({ demand: 2 })).resources)).toEqual(['iPhone 17']);
  });

  it('boots a virtual device rather than a phone out of reach or an emulator that adb lists as offline', async () => {
    const phone = { id: 'PHONE', name: 'iPhone 18 Pro', kind: 'device', osVersion: '28.0', booted: false } as const;
    const ios = harness({ device: undefined });
    ios.fake.list(phone, { name: 'iPhone 16', osVersion: '26.2', booted: false });
    expect(driven((await ios.prepare()).resources)).toEqual(['iPhone 16']);

    const android = harness({ platform: 'android', device: undefined });
    android.fake.list({ id: 'emulator-5554', name: 'emulator-5554', booted: false }, { id: 'Pixel_9', name: 'Pixel_9', booted: false });
    expect(driven((await android.prepare()).resources)).toEqual(['Pixel_9']);

    const none = harness({ device: undefined });
    none.fake.list(phone);
    await expect(none.prepare()).rejects.toMatchObject({ code: 'TEST_SETUP_FAILED', message: expect.stringContaining('iPhone 18 Pro (PHONE) cannot be reached') });
    expect(none.fake.methods()).toEqual(['listDevices']);
  });

  it('says what the driver knows when no device is here, or none has the configured name', async () => {
    const none = harness({ device: undefined });
    none.fake.respond('listDevices', () => ({ devices: [], warnings: ['adb was not found'] }));
    await expect(none.prepare()).rejects.toMatchObject({ category: 'configuration', code: 'TEST_SETUP_FAILED', message: expect.stringMatching(/^no ios device is here to drive.*adb was not found$/) });

    const typo = harness({ device: 'iPhone 71' });
    typo.fake.list(E17);
    await expect(typo.prepare()).rejects.toMatchObject({
      code: 'INVALID_CONFIG',
      message: 'mobile: no device is named "iPhone 71"; the ios devices here are iPhone 17e (U-17E)',
    });
  });

  it('locally drives the first booted devices and logs the ones it leaves alone', async () => {
    for (const ci of ['', '0', 'false', 'False']) {
      vi.stubEnv('CI', ci);
      const h = harness({ device: undefined });
      h.fake.list(E17, P17);
      const { lines, onEvent } = notices();
      expect(driven((await h.prepare({ onEvent })).resources), `CI=${JSON.stringify(ci)}`).toEqual(['U-17E']);
      expect(lines.at(-1), `CI=${JSON.stringify(ci)}`).toBe('driving 1 ios device(s); not driving iPhone 17 Pro (U-17P)');
      await disposeHarnesses();
    }
  });

  describe('in CI', () => {
    const inCi = (): Harness => {
      vi.stubEnv('CI', 'true');
      const h = harness({ device: undefined });
      h.fake.list(E17, P17);
      return h;
    };

    it('fails with INVALID_CONFIG when more free booted devices match than slots', async () => {
      const h = inCi();
      await expect(h.prepare()).rejects.toMatchObject({
        code: 'INVALID_CONFIG',
        message:
          '2 free booted ios device(s) match, but this run only needs 1 worker slot(s) (iPhone 17e (U-17E), iPhone 17 Pro (U-17P)); in CI, set `device` on the target or pass `--device` (`E2E_DEVICE`) to choose one (fewer runnable work units reduce slots below `workers`)',
      });
      expect(h.fake.methods()).not.toContain('bootDevice');
    });

    it('takes the one that is free, reserved for this run, or named, and all when every slot needs one', async () => {
      const oneFree = inCi();
      oneFree.fake.holdElsewhere('U-17E');
      expect(driven((await oneFree.prepare()).resources)).toEqual(['U-17P']);
      expect(driven((await inCi().prepare({ demand: 2 })).resources)).toEqual(['U-17E', 'U-17P']);
      expect(driven((await inCi().prepare({ reservedResources: ['U-17E'] })).resources)).toEqual(['U-17P']);
      const reserved = inCi();
      await expect(reserved.prepare({ reservedResources: ['U-17E', 'U-17P'] })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
      expect(reserved.fake.methods()).not.toContain('bootDevice');
      vi.stubEnv('E2E_DEVICE', 'iPhone 17 Pro');
      expect(driven((await inCi().prepare()).resources)).toEqual(['U-17P']);
    });
  });

  it('reads a configured entry as a device id first, then as a name, case and separators aside, one device per entry', async () => {
    const h = harness({ device: ['r58m12abcde', 'Pixel_8', 'pixel 8', 'Pixel 9'], platform: 'android' });
    h.fake.list({ id: 'R58M12ABCDE', name: 'Pixel 8' }, { id: '1A2B3C4D', name: 'Pixel 8' }, { id: '5E6F7A8B', name: 'Pixel 8', booted: false }, { id: 'emulator-5554', name: 'Pixel_9' });
    expect(driven((await h.prepare({ demand: 4 })).resources)).toEqual(['R58M12ABCDE', '1A2B3C4D', '5E6F7A8B', 'emulator-5554']);
  });

  it('knows an iPhone that is reserved for this run by its UDID in either case', async () => {
    const h = harness({ device: 'iPhone 17' });
    h.fake.list({ id: '00008150-001A2B3C4D5E6F70', name: 'iPhone 17', kind: 'device' });
    await expect(h.prepare({ reservedResources: ['00008150-001a2b3c4d5e6f70'] })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  });

  it('lists no devices for a target that names its device by simulator UDID or emulator serial', async () => {
    for (const [device, platform] of [['emulator-5556', 'android'], [HELD_UDID, 'ios']] as const) {
      const h = harness({ device, platform });
      expect(driven((await h.prepare()).resources)).toEqual([device]);
      expect(h.fake.methods()).not.toContain('listDevices');
    }
  });

  it.each(['listDevices', 'bootDevice'] as const)('ends the run when %s fails, without trying another device', async (method) => {
    const h = harness({ device: undefined });
    h.fake.list(E17, P17);
    h.fake.respond(method, () => {
      throw new Refusal('ENGINE_FAILURE', 'simctl failed');
    });
    await expect(h.prepare()).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('simctl failed') });
    expect(h.fake.of(method)).toHaveLength(1);
  });

  it('boots the devices of all slots at once, and lets go of every one when a boot fails', async () => {
    const h = harness({ device: ['A', 'B'] });
    h.fake.list('A', 'B');
    h.fake.respond('bootDevice', async ([, id], { signal }) => {
      if (id === 'B') throw new Refusal('ENGINE_FAILURE', 'simctl failed');
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
    });
    await expect(h.prepare({ demand: 2 })).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.stringContaining('simctl failed') });
    expect(h.fake.reserved.size).toBe(0);
  });

  it('is cancelled once the driver is done with the boot, with the device free for the next run', async () => {
    const h = harness({ device: 'A' });
    h.fake.list('A');
    const booted = deferred();
    h.fake.respond('bootDevice', () => booted.promise);
    const cancel = new AbortController();
    const refused = h.prepare({ signal: cancel.signal }).catch((cause: unknown) => ({ cause, reserved: [...h.fake.reserved] }));
    await vi.waitFor(() => expect(h.fake.methods()).toContain('bootDevice'));
    cancel.abort();
    await new Promise(setImmediate);
    expect([...h.fake.reserved]).toEqual(['A']);
    booted.resolve();
    expect(await refused).toMatchObject({ cause: { code: 'CANCELLED' }, reserved: [] });
  });

  it('lets go of a device whose reservation ends after the run was cancelled', async () => {
    const h = harness({ device: 'A' });
    h.fake.list('A');
    const [asked, answered] = [deferred(), deferred()];
    h.fake.respond('reserveDevice', () => {
      asked.resolve();
      return answered.promise;
    });
    const cancel = new AbortController();
    const refused = h.prepare({ signal: cancel.signal }).catch((cause: unknown) => ({ cause, reserved: [...h.fake.reserved] }));
    await asked.promise;
    cancel.abort();
    answered.resolve();
    expect(await refused).toMatchObject({ cause: { code: 'CANCELLED' }, reserved: [] });
    expect(h.fake.methods()).not.toContain('bootDevice');
  });
});

describe('a device another session holds', () => {
  it('is passed over for the next free one, and the run gets fewer workers when there is none', async () => {
    const h = harness({ device: ['A', 'B', 'C'] });
    h.fake.list('A', 'B', 'C');
    h.fake.holdElsewhere('B');
    const { lines, onEvent } = notices();
    const first = await h.prepare({ demand: 2, onEvent });
    expect(driven(first.resources)).toEqual(['A', 'C']);
    await first.dispose!(cleanup());
    expect(lines).toContain('another session drives B; trying the next free device');
    expect(driven((await h.prepare({ demand: 3 })).resources)).toEqual(['A', 'C']);
  });

  it('fails prepare with its refusal when no other device is left', async () => {
    const h = harness({ device: undefined });
    h.fake.list('A', 'B');
    h.fake.holdElsewhere('A', 'B');
    await expect(h.prepare()).rejects.toMatchObject({
      code: 'ENGINE_FAILURE',
      retryable: false,
      message: expect.stringMatching(/another session drives the device B; no other ios device in the pool is free: boot another one, end the run or session that holds it, or name a free one/),
    });
    await expect(h.prepare({ overrides: { device: 'A' } })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', message: expect.stringContaining('another session drives the device A') });
  });

  it('is left to the run that got it first, and the other run takes the next free one', async () => {
    const h = harness({ device: ['A', 'B'] });
    h.fake.list('A', 'B');
    const [first, second] = await Promise.all([h.prepare(), h.prepare()]);
    expect([first, second].map(({ resources }) => driven(resources))).toEqual([['A'], ['B']]);
    await first.dispose!(cleanup());
    expect(driven((await h.prepare()).resources)).toEqual(['A']);
  });

  it('is passed over by a second context, which says so on its own handle', async () => {
    const h = harness({ device: ['A', 'B', 'C'] });
    h.fake.list('A', 'B', 'C');
    h.fake.holdElsewhere('B');
    const { lines, onEvent } = notices();
    await h.start({ resource: { binding: { deviceId: 'A', device: 'A' }, session: 'e2e-run-1-0' }, onEvent });
    await h.open();
    const second = await h.open();
    const message = 'another session drives B; trying the next free device';
    expect(h.events).toContainEqual({ type: 'notice', message });
    expect(lines).not.toContain(message);
    expect(surfaceOf(second)!.boundDevice).toMatchObject({ deviceId: 'C', session: expect.stringMatching(/^e2e-run-1-0-ctx-[0-9a-f]{8}$/) });
    await second.dispose(cleanup());
  });
});

it('closes the device session that opens after start was cancelled', async () => {
  const h = harness({ device: 'iPhone 17' });
  const opened = deferred();
  h.fake.respond('openSession', () => opened.promise);
  const cancel = new AbortController();
  const refused = expect(h.start({ signal: cancel.signal })).rejects.toMatchObject({ code: 'CANCELLED' });
  await vi.waitFor(() => expect(h.fake.methods()).toContain('openSession'));
  cancel.abort();
  await refused;
  expect(h.fake.methods()).not.toContain('close');
  opened.resolve();
  await vi.waitFor(() => expect(h.fake.of('close')).toHaveLength(1));
});
