import { FIRST_SCREEN, type Screen } from '@e2e-dev/core/engine';
import { describe, expect, it } from 'vitest';
import { electronHandle } from '../../src/session-handle.ts';
import { createScreenMembers } from '../../src/screen-members.ts';
import type { ElectronSurface } from '../../src/surface.ts';
import { testSteps } from './helpers/steps.ts';
import { call, testSurface } from './helpers/surface.ts';

function members(surface: ElectronSurface, screen: string) {
  return createScreenMembers(surface, {} as Screen, testSteps(1_000, { screenId: screen }));
}

describe('a screen of an app that is not running', () => {
  it('fails url(), evaluate(), and reload() with INVALID_STATE, on `screen` and on a window by id', async () => {
    const surface = testSurface();
    const notRunning = { code: 'INVALID_STATE', message: expect.stringMatching(/the app is not running/) };
    await expect(electronHandle(surface).screens.url(call(1_000, undefined, FIRST_SCREEN))).rejects.toMatchObject(notRunning);
    await expect(members(surface, FIRST_SCREEN).evaluate(() => 1)).rejects.toMatchObject(notRunning);
    await expect(members(surface, FIRST_SCREEN).reload()).rejects.toMatchObject(notRunning);
    await expect(electronHandle(surface).screens.url(call(1_000, undefined, '1'))).rejects.toMatchObject(notRunning);
    await expect(members(surface, '1').evaluate(() => 1)).rejects.toMatchObject(notRunning);
  });

  it('fails focus and close the same way, and input with INVALID_STATE', async () => {
    const surface = testSurface();
    expect(() => surface.screenWindow(FIRST_SCREEN)).toThrow(expect.objectContaining({ code: 'INVALID_STATE', message: expect.stringMatching(/the app is not running/) }));
    expect(() => surface.screenWindow('1')).toThrow(expect.objectContaining({ code: 'INVALID_STATE' }));
    await expect(surface.pressKey('Enter', call(1_000, undefined, FIRST_SCREEN))).rejects.toMatchObject({ code: 'INVALID_STATE', message: expect.stringMatching(/the app is not running/) });
  });

  it('declares the navigation timeout budget for screen.reload()', async () => {
    const surface = testSurface();
    const declared: unknown[] = [];
    const capturing: Parameters<typeof createScreenMembers>[2] = (step, run) => (...args) => {
      if (step.name === 'screen.reload') {
        declared.push(typeof step.timeout === 'function' ? step.timeout(...args) : step.timeout);
      }
      return run(call(1_000, undefined, FIRST_SCREEN), ...args);
    };
    await expect(createScreenMembers(surface, {} as Screen, capturing).reload()).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(declared).toEqual(['navigation']);
  });
});

describe('a screen\'s waitForURL while the app quits', () => {
  it.each([FIRST_SCREEN, '2'])('waits for the app to exit after all windows close on screen %s', async (screen) => {
    const surface = testSurface();
    let running = true;
    Object.defineProperty((surface as unknown as { app: object }).app, 'running', { get: () => running });
    let settled = false;
    const waiting = members(surface, screen).waitForURL(/never\.html$/, { timeout: 5_000 }).finally(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(settled).toBe(false);
    running = false;
    await expect(waiting).rejects.toMatchObject({ code: 'INVALID_STATE', message: expect.stringMatching(/the app is not running/) });
  });
});

describe('window titles', () => {
  function addPage(surface: ElectronSurface, address: string, title: () => Promise<string>): void {
    const windows = (surface as unknown as { windowList: { add(page: unknown): unknown } }).windowList;
    windows.add({ url: () => address, title, isClosed: () => false, on: () => () => undefined });
  }

  it('times out a direct read when the renderer never answers', async () => {
    const surface = testSurface();
    addPage(surface, 'https://app.example/', () => new Promise<string>(() => {}));
    Object.defineProperty(surface['app'], 'running', { get: () => true });
    await expect(electronHandle(surface).screens.title!(call(50, undefined, FIRST_SCREEN))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
  });

  it('keeps the open titles on the last millisecond of a screen wait', async () => {
    const surface = testSurface();
    for (const title of ['Sign In', 'Settings']) {
      addPage(surface, 'https://app.example/', () => new Promise((resolve) => setTimeout(resolve, 10, title)));
    }
    expect((await surface.screens(call(1))).screens.map((window) => window.title)).toEqual(['Sign In', 'Settings']);
  });

  it('titles a window on a page outside the app\'s directory', async () => {
    const surface = testSurface();
    addPage(surface, 'https://app.example/', async () => 'Checkout');
    addPage(surface, 'file:///Users/someone/notes.html', async () => 'Release notes');
    const { screens: listed, activeId } = await surface.screens(call());
    expect(listed.map(({ title, location, id }) => [title, location, id === activeId])).toEqual([
      ['Checkout', 'https://app.example/', true],
      ['Release notes', 'file:///Users/someone/notes.html', false],
    ]);
  });
});
