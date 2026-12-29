import { holdsSecret } from './fixture-arguments.ts';
import { statSync } from 'node:fs';
import path from 'node:path';
import { ConfigurationError, rejectUnknownKeys, TestError } from '@e2e-dev/core/engine';

export const REFUSED_ENV: ReadonlySet<string> = new Set(['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS']);

export interface LaunchExtra {
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly cwd?: string;
}

/**
 * Options of the Electron engine. Every optional value also accepts
 * `undefined`, so values read straight from `process.env` need no
 * conditional spread.
 */
export type ElectronOptions = ElectronSettings & (
  | { readonly executablePath: string }
  | { readonly app: ElectronAppOptions & { readonly appPath: string } }
);

interface ElectronSettings {
  readonly app?: ElectronAppOptions | undefined;
  /**
   * The executable to start: a packaged app's binary, or an Electron binary
   * of your own; relative to the project root. Default: the `electron`
   * package installed in the project, which runs the engine's `app.appPath`.
   */
  readonly executablePath?: string | undefined;
  /**
   * Variables added to the app's environment. The app does not get the run's
   * environment, only what a process needs to start and draw (`PATH`,
   * `HOME`, the locale, the display): pass anything else it reads here.
   */
  readonly env?: Readonly<Record<string, string>> | undefined;
  /** The directory the app's process starts in: absolute, or relative to the project root. Default: the project root. */
  readonly cwd?: string | undefined;
  /** The attribute `getByTestId` reads. Default `data-testid`. */
  readonly testIdAttribute?: string | undefined;
  /**
   * How long the engine waits after an action the agent took before the
   * agent observes again, in milliseconds; `false` skips the wait. A test's
   * own steps never wait: `expect` polls their outcome. Default 100.
   */
  readonly settle?: number | false | undefined;
  /**
   * Emulates a touchscreen in every window. `tap()`, `doubleTap()`,
   * `check()`, `uncheck()`, `longPress()`, `dragTo()`, `swipe()`, the tap
   * that opens a file chooser in `setInputFiles()`, and the taps and swipes
   * at a point send touch events; `click()`, `dblclick()`,
   * `hover()`, `secondaryTap()`, and `screen.mouse` stay mouse input.
   * Default `false`.
   */
  readonly touchscreen?: boolean | undefined;
}

const OPTION_KEYS = Object.keys({
  app: true,
  executablePath: true,
  env: true,
  cwd: true,
  testIdAttribute: true,
  settle: true,
  touchscreen: true,
} satisfies Record<keyof ElectronOptions, true>);

export interface ResolvedElectronOptions {
  readonly executablePath?: string;
  readonly env: Readonly<Record<string, string>>;
  readonly cwd?: string;
  readonly testIdAttribute: string;
  readonly settleMs: number;
  readonly touchscreen: boolean;
}

export function ownedArgument(argument: string, platform: NodeJS.Platform = process.platform): string | undefined {
  const trimmed = platform === 'win32' ? argument.replace(/^[\s\u0085]+|[\s\u0085]+$/g, '').replace(/^\//, '-') : argument.trim();
  if (/^--?user-data-dir(?:=|$)/i.test(trimmed)) return 'must not set --user-data-dir: the engine gives every attempt an empty one of its own';
  const port = /^--?(inspect(?:-(?:brk(?:-node)?|port|publish-uid))?|debug-port|remote-debugging-port|remote-debugging-pipe)(?:=|$)/i.exec(trimmed);
  if (port !== null) return `must not set --${port[1]!.toLowerCase()}: the engine opens the inspector and the DevTools pipe it drives the app through itself`;
  return undefined;
}

/** The fields of an engine's `app` an Electron target reads. */
export interface ElectronAppOptions {
  /** The app the Electron binary runs: its directory or main script, relative to the project root. */
  readonly appPath?: string | undefined;
  /** Arguments after the app path: the app's own switches and Chromium's. */
  readonly launchArguments?: readonly string[] | undefined;
}

const DEFAULT_SETTLE_MS = 100;

const ATTRIBUTE_NAME = /^[A-Za-z_:][A-Za-z0-9_:.-]*$/;

export function resolveOptions(options: ElectronSettings | undefined): ResolvedElectronOptions {
  const bag: ElectronSettings = options === undefined ? {} : options;
  if (typeof bag !== 'object' || bag === null || Array.isArray(bag)) throw new ConfigurationError('INVALID_CONFIG', 'electron() options must be an object');
  rejectUnknownKeys('electron() options', bag, OPTION_KEYS);
  const { executablePath, env, cwd, testIdAttribute, settle, touchscreen } = bag;
  if (executablePath !== undefined && (typeof executablePath !== 'string' || executablePath === '')) {
    throw new ConfigurationError('INVALID_CONFIG', 'electron({ executablePath }) must be a path to an executable');
  }
  checkEnv('electron({ env })', env, 'INVALID_CONFIG');
  checkCwdShape('electron({ cwd })', cwd, 'INVALID_CONFIG');
  if (testIdAttribute !== undefined && (typeof testIdAttribute !== 'string' || !ATTRIBUTE_NAME.test(testIdAttribute))) {
    throw new ConfigurationError('INVALID_CONFIG', `electron({ testIdAttribute }) must be an attribute name such as "data-testid", got ${JSON.stringify(testIdAttribute)}`);
  }
  if (settle !== undefined && settle !== false && (!Number.isInteger(settle) || settle < 0)) {
    throw new ConfigurationError('INVALID_CONFIG', 'electron({ settle }) must be a whole number of milliseconds, or false');
  }
  if (touchscreen !== undefined && typeof touchscreen !== 'boolean') throw new ConfigurationError('INVALID_CONFIG', 'electron({ touchscreen }) must be true or false');
  return {
    ...(executablePath === undefined ? {} : { executablePath }),
    env: env ?? {},
    ...(cwd === undefined ? {} : { cwd }),
    testIdAttribute: testIdAttribute ?? 'data-testid',
    settleMs: settle === false ? 0 : (settle ?? DEFAULT_SETTLE_MS),
    touchscreen: touchscreen ?? false,
  };
}

type RefusalCode = 'INVALID_CONFIG' | 'INVALID_ARGUMENT';

function refusal(code: RefusalCode, message: string): Error {
  return code === 'INVALID_CONFIG' ? new ConfigurationError(code, message) : new TestError(code, message);
}

export function checkLaunchArguments(value: unknown, code: RefusalCode = 'INVALID_CONFIG'): string[] {
  const label = code === 'INVALID_CONFIG' ? 'app.launchArguments' : 'app.open({ launchArguments })';
  const args: unknown[] | undefined = Array.isArray(value) ? [...(value as readonly unknown[])] : undefined;
  if (!args?.every((argument) => typeof argument === 'string')) throw refusal(code, `${label} must be a list of strings`);
  for (const [index, argument] of args.entries()) {
    if (argument.includes('\u0000')) throw refusal(code, `${label} item ${index} holds a NUL character`);
    const owned = ownedArgument(argument);
    if (owned !== undefined) throw refusal(code, `${label} ${owned}`);
  }
  return args;
}

function checkEnv(label: string, env: unknown, code: RefusalCode): asserts env is Readonly<Record<string, string>> | undefined {
  if (env === undefined) return;
  if (typeof env !== 'object' || env === null || Array.isArray(env) || Object.values(env).some((value) => typeof value !== 'string')) {
    throw refusal(code, `${label} must be an object of variable name to string value`);
  }
  const invalid = Object.keys(env).find((name) => name === '' || name.includes('='));
  if (invalid !== undefined) {
    throw refusal(code, `${label} must not have ${invalid === '' ? 'an empty variable name' : 'a variable name containing "="'}`);
  }
  const refused = Object.keys(env).find((name) => REFUSED_ENV.has(name.toUpperCase()));
  if (refused !== undefined) {
    throw refusal(code, `${label} must not set ${refused}: ${refused.toUpperCase() === 'NODE_OPTIONS' ? 'the engine starts the app with its own Node.js switches' : 'it starts the binary as plain Node.js, which opens no window'}`);
  }
}

function checkCwdShape(label: string, cwd: unknown, code: RefusalCode): asserts cwd is string | undefined {
  if (cwd !== undefined && (typeof cwd !== 'string' || cwd === '')) throw refusal(code, `${label} must be a path to a directory`);
}

export function cwdProblem(label: string, projectRoot: string, cwd: string | undefined): string | undefined {
  if (cwd === undefined) return undefined;
  const resolved = path.resolve(projectRoot, cwd);
  return statSync(resolved, { throwIfNoEntry: false })?.isDirectory() === true ? undefined : `${label} names ${resolved}, which is not a directory`;
}

export function checkCwd(label: string, projectRoot: string, cwd: string | undefined, code: RefusalCode): void {
  const problem = cwdProblem(label, projectRoot, cwd);
  if (problem !== undefined) throw refusal(code, problem);
}

const LAUNCH_KEYS = ['launchArguments', 'env', 'cwd', 'restart'];

export function checkLaunchOptions(
  options: unknown,
  projectRoot: string,
): { restart: boolean; extra?: LaunchExtra } {
  const label = 'app.open()';
  if (options === undefined) return { restart: false };
  rejectUnknownKeys(`${label} options`, options as object, LAUNCH_KEYS, 'INVALID_ARGUMENT');
  if (holdsSecret(options)) throw new ConfigurationError('POLICY_DENIED', 'app.open() cannot take a secret in its arguments or variables');
  const { restart = false, launchArguments, env, cwd } = options as Record<string, unknown> & { restart?: boolean };
  if (launchArguments === undefined && env === undefined && cwd === undefined) return { restart };
  const args = launchArguments === undefined ? [] : checkLaunchArguments(launchArguments, 'INVALID_ARGUMENT');
  checkEnv('app.open({ env })', env, 'INVALID_ARGUMENT');
  checkCwdShape('app.open({ cwd })', cwd, 'INVALID_ARGUMENT');
  checkCwd('app.open({ cwd })', projectRoot, cwd, 'INVALID_ARGUMENT');
  return { restart, extra: { args, env: { ...env }, ...(cwd === undefined ? {} : { cwd }) } };
}
