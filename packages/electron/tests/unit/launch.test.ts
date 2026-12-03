import { describe, expect, it } from 'vitest';
import { keyChord } from '../../src/actions.ts';
import { launchEnv } from '../../src/app-process.ts';
import { processArguments } from '../../src/launcher.ts';

describe('launchEnv', () => {
  it('gives the app what a process needs to start and draw, never the rest of the run\'s environment', () => {
    const run = { PATH: '/bin', HOME: '/home/ada', DISPLAY: ':99', LC_ALL: 'C', SystemRoot: 'C:\\Windows', OPENAI_API_KEY: 'sk-secret', AI_GATEWAY_API_KEY: 'secret', GITHUB_TOKEN: 'ghs', MODE: 'run', UNSET: undefined };
    expect(launchEnv(run, [])).toEqual({ PATH: '/bin', HOME: '/home/ada', DISPLAY: ':99', LC_ALL: 'C', SystemRoot: 'C:\\Windows' });
  });

  it('adds the engine\'s env option over it, and never ELECTRON_RUN_AS_NODE or NODE_OPTIONS in any case', () => {
    expect(launchEnv({ PATH: '/bin', ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '--inspect' }, [{ PATH: '/app/bin', API_URL: 'http://localhost', electron_run_as_node: '1', Node_Options: '--x' }])).toEqual({ PATH: '/app/bin', API_URL: 'http://localhost' });
  });

  it('lays a test\'s variables over the engine\'s, by name in any case on Windows', () => {
    const layers = [{ TESTBED_MODE: 'engine', KEPT: '1' }, { testbed_mode: 'test' }];
    expect(launchEnv({ Path: 'C:\\bin' }, layers, 'win32')).toEqual({ Path: 'C:\\bin', KEPT: '1', testbed_mode: 'test' });
    expect(launchEnv({ Path: 'C:\\bin' }, [{ PATH: 'C:\\app' }], 'win32')).toEqual({ PATH: 'C:\\app' });
    // Elsewhere the two names are two variables.
    expect(launchEnv({}, layers, 'linux')).toEqual({ TESTBED_MODE: 'engine', KEPT: '1', testbed_mode: 'test' });
    expect(launchEnv({}, [{ MODE: 'engine' }, { MODE: 'test' }], 'linux')).toEqual({ MODE: 'test' });
  });

  it('leaves out empty variable names and variable names holding =', () => {
    expect(launchEnv({ PATH: '/bin', 'LC_ALL=NODE_OPTIONS': '1' }, [{ '': '1', 'NODE_OPTIONS=--inspect': '1', 'A=B': '2', KEPT: 'yes' }])).toEqual({ PATH: '/bin', KEPT: 'yes' });
  });
});

describe('processArguments', () => {
  it('opens the main process\'s inspector and the DevTools pipe, and no port, before the caller\'s arguments', () => {
    const drawing = ['--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling'];
    expect(processArguments(['/app'], 'win32')).toEqual(['--inspect=0', '--remote-debugging-pipe', '--force-color-profile=srgb', ...drawing, '--disable-features=CalculateNativeWinOcclusion', '/app']);
    expect(processArguments(['--force-color-profile=display-p3-d65', '--disable-features=Other'], 'win32')).toEqual(['--inspect=0', '--remote-debugging-pipe', ...drawing, '--force-color-profile=display-p3-d65', '--disable-features=Other']);
  });

  it('turns Chromium\'s sandbox off on Linux, once', () => {
    expect(processArguments([], 'linux')).toContain('--no-sandbox');
    expect(processArguments(['--no-sandbox'], 'linux').filter((argument) => argument === '--no-sandbox')).toHaveLength(1);
    expect(processArguments([], 'win32')).not.toContain('--no-sandbox');
  });

  it('keeps macOS from asking to reopen the windows of an app that quit uncleanly, after the app\'s path and arguments', () => {
    expect(processArguments(['/app', '--greeting=hi'], 'darwin').slice(-4)).toEqual(['/app', '--greeting=hi', '-ApplePersistenceIgnoreState', 'YES']);
    expect(processArguments(['/app'], 'linux')).not.toContain('-ApplePersistenceIgnoreState');
  });
});

describe('keyChord', () => {
  it('splits a key of the contract grammar into the key and the modifiers held with it', () => {
    expect(keyChord('Enter')).toEqual({ key: 'Enter', modifiers: [] });
    expect(keyChord('Space')).toEqual({ key: 'Space', modifiers: [] });
    expect(keyChord('Shift+Space')).toEqual({ key: 'Space', modifiers: ['Shift'] });
    expect(keyChord('ControlOrMeta+A')).toEqual({ key: 'A', modifiers: ['ControlOrMeta'] });
    expect(keyChord('Shift++')).toEqual({ key: '+', modifiers: ['Shift'] });
  });

  it('refuses a key the keyboard has none for', () => {
    expect(() => keyChord('é')).toThrow(/cannot press/);
    expect(() => keyChord('Not+A+Key+At+All')).toThrow(/not a key of the contract grammar/);
  });
});
