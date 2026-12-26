import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { mobile } from '../../src/engine.ts';
import type { MobileAppOptions } from '../../src/options.ts';
import { harness } from '../helpers/harness.ts';

describe('manifest', () => {
  it('identifies an app by its bundle id, else by its build path relative to the project', () => {
    const identity = (app: MobileAppOptions, projectRoot: string) => mobile({ platform: 'ios', app }).appIdentity({ projectRoot });
    const first = path.resolve('/runner-a/repo');
    const second = path.resolve('/runner-b/checkout');
    for (const appPath of ['./build/../Example.app/', path.join(first, 'Example.app')]) expect(identity({ appPath }, first)).toBe('Example.app');
    expect(identity({ appPath: path.join(second, 'Example.app') }, second)).toBe('Example.app');
    expect(identity({ appPath: '/build/Example.app/' }, first)).toBe('/build/Example.app');
    expect(identity({ appPath: '/build/Example.app', bundleId: 'com.example.app' }, first)).toBe('com.example.app');
  });

  it('keeps the engine static and declares every operation on the handle it opens', async () => {
    const h = harness({ platform: 'android' });
    expect(h.engine.name).toBe('mobile');
    expect(h.engine.version).not.toBe('unknown');
    expect(h.engine.replayProfile!({ device: 'local-udid' })).toBeUndefined();
    expect(h.engine.doctor).toBeTypeOf('function');
    expect(h.engine.provision).toBeTypeOf('function');
    await h.start();
    const handle = await h.open();
    expect(Object.keys(handle).toSorted()).toEqual([
      'actions', 'artifacts', 'back', 'closeApp', 'dispose', 'extend', 'info', 'keyboard', 'locate', 'measureViewportIntersection',
      'navigate', 'observe', 'openApp', 'perform', 'performAt', 'pointerActions', 'reset', 'storage',
    ]);
    expect(Object.keys(handle.keyboard!).toSorted()).toEqual(['dismiss', 'press', 'type']);
    expect(Object.keys(handle.artifacts!).toSorted()).toEqual(['screenshot', 'startVideo', 'stopVideo']);
    expect(Object.keys(handle.storage!).toSorted()).toEqual(['get', 'set']);
    expect(handle.actions!.kinds).toEqual(['tap', 'doubleTap', 'multiTap', 'longPress', 'fill', 'clear', 'press', 'check', 'uncheck', 'focus', 'hover', 'dragTo', 'swipe', 'scrollTo', 'scrollIntoView']);
    expect(handle.pointerActions).toEqual({ kinds: ['tap', 'doubleTap', 'longPress', 'swipeTo'] });
  });

  it('rejects an option it does not know, naming the nearest', () => {
    expect(() => harness({ sesion: 'e2e-ios' } as never)).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: 'mobile() has unknown key "sesion"; did you mean "session"?' }),
    );
    for (const options of [undefined, {}, { platform: 'tvos' }, { platform: 'iOS' }, { platform: 'Android' }]) {
      expect(() => mobile(options as never)).toThrowError(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining("mobile() needs platform: 'ios' or 'android'") }));
    }
    expect(() => mobile({ platform: 'ios', app: 'x' } as never)).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining('mobile() needs app.bundleId or app.appPath in its options') }),
    );
  });

  it('requires a bundle id or a build and refuses a URL or a local file', () => {
    const validate = (app: object) => mobile({ platform: 'ios', app: app as never });
    expect(validate({ bundleId: 'com.example.app' }).platform).toBe('ios');
    expect(validate({ appPath: './build/App.app' }).platform).toBe('ios');
    expect(validate({ bundleId: 'com.example.app', appPath: './build/App.app' }).platform).toBe('ios');
    expect(() => validate({})).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining('mobile() needs app.bundleId or app.appPath') }),
    );
    expect(() => validate({ bundleId: 'myapp://orders' })).toThrowError(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining('screen.navigate') }));
    expect(() => validate({ url: 'file:///tmp/index.html' })).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining('names a file on this machine') }),
    );
    expect(() => validate({ url: 'http://127.0.0.1:3000', bundleId: 'com.example.app' })).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringMatching(/cannot open a website in the device's browser yet.*a simulator shares this machine's loopback/) }),
    );
    expect(() => mobile({ platform: 'android', app: { url: 'http://127.0.0.1:3000' } as never })).toThrowError(
      expect.objectContaining({ message: expect.stringContaining('127.0.0.1 on an Android emulator is the emulator itself (this machine is 10.0.2.2)') }),
    );
    expect(() => validate({ url: 'http://127.0.0.1:3000' })).toThrowError(expect.objectContaining({ message: expect.not.stringContaining('10.0.2.2') }));
  });

  it('owns every app field core does not read: unknown keys and blank or mistyped values are refused', () => {
    const validate = (app: object) => mobile({ platform: 'ios', app: app as never });
    expect(() => validate({ bundleId: 'com.example.app', bundelId: 'x' })).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: 'app has unknown key "bundelId"; did you mean "bundleId"?' }),
    );
    expect(() => validate({ bundleId: 'com.example.app', environment: 'staging' })).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: 'app.environment belongs on the target: { engine: mobile({ platform, app }), environment }' }),
    );
    for (const field of ['bundleId', 'appPath']) {
      for (const value of ['', '  ', 42]) {
        expect(() => validate({ [field]: value })).toThrowError(expect.objectContaining({ code: 'INVALID_CONFIG', message: `app.${field} must be a non-empty string` }));
      }
    }
    expect(() => validate({ bundleId: 'com.example.app', permissions: 'none' })).toThrowError(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(() => validate({ bundleId: 'com.example.app', launchArguments: 'x' })).toThrowError(expect.objectContaining({ code: 'INVALID_CONFIG' }));
    expect(() => validate({ bundleId: 'com.example.app', identity: 'shop' })).toThrow('app.identity belongs on the target: { engine: mobile({ platform, app }), appIdentity }');
  });

  it('checks app.linkBase: an absolute URL or a bare scheme, no refused scheme, query, fragment, or padding, never echoed', () => {
    const validate = (linkBase: unknown) => mobile({ platform: 'ios', app: { bundleId: 'com.example.app', linkBase } as never });
    for (const good of ['shopapp://', 'shopapp://shop', 'https://shop.example.com/app']) expect(() => validate(good), good).not.toThrow();
    for (const bad of ['', ' ', 42, 'not a url', 'file:///etc/', 'javascript:x', 'https://shop.example.com/?', 'shopapp://#', ' https://shop.example.com']) {
      expect(() => validate(bad), String(bad)).toThrowError(expect.objectContaining({ code: 'INVALID_CONFIG', message: expect.stringContaining('app.linkBase') }));
    }
    expect(() => validate('https://shop.example.com/?token=secret-123')).toThrowError(expect.not.objectContaining({ message: expect.stringContaining('secret-123') }));
  });

  it('rejects a permission name or state it does not know on the target, naming the nearest name', () => {
    const validate = (permissions: unknown) => mobile({ platform: 'ios', app: { bundleId: 'com.example.app', permissions } as never });
    expect(() => validate({ camerra: 'grant' })).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: 'app.permissions has unknown key "camerra"; did you mean "camera"?' }),
    );
    expect(() => validate({ bluetooth: 'grant' })).toThrowError(
      expect.objectContaining({ message: expect.stringMatching(/^app\.permissions has unknown key "bluetooth"; expected one of camera, microphone/) }),
    );
    expect(() => validate({ camera: 'granted' })).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG', message: 'app.permissions.camera must be one of grant, deny, reset, got "granted"' }),
    );
    expect(() => validate({ camera: 'grant', 'media-library': 'deny', photos: undefined })).not.toThrow();
    expect(() => validate('all')).not.toThrow();
  });
});
