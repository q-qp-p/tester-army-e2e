import type { LaunchArgumentValue } from '@e2e-dev/core';
import { ConfigurationError, TestError } from '@e2e-dev/core/engine';
import type { MobilePlatform } from './options.ts';

type Code = 'INVALID_CONFIG' | 'INVALID_ARGUMENT';

export type ResolvedLaunchArguments = readonly string[] | Readonly<Record<string, LaunchArgumentValue>>;

function isArgumentList(launchArguments: ResolvedLaunchArguments): launchArguments is readonly string[] {
  return Array.isArray(launchArguments);
}

const IOS_ONLY_ARGUMENTS: ReadonlySet<string> = new Set([
  'AppleLanguages',
  'AppleLocale',
  'AppleKeyboards',
  'AppleMeasurementUnits',
  'AppleMetricUnits',
  'AppleTemperatureUnit',
  'AppleFirstWeekday',
  'AppleTextDirection',
  'AppleICUForce24HourTime',
  'AppleICUForce12HourTime',
  'NSDoubleLocalizedStrings',
  'NSShowNonLocalizedStrings',
  'NSForceRightToLeftWritingDirection',
]);

export function launchArgumentsForOpen(platform: MobilePlatform, declared: unknown): ResolvedLaunchArguments | undefined {
  const label = 'app.open({ launchArguments })';
  const launchArguments = checkLaunchArguments(label, declared, 'INVALID_ARGUMENT');
  assertLaunchArgumentsFor(platform, label, launchArguments, 'INVALID_ARGUMENT');
  return launchArguments;
}

export function assertLaunchArgumentsFor(platform: MobilePlatform, label: string, launchArguments: ResolvedLaunchArguments | undefined, code: Code = 'INVALID_CONFIG'): void {
  if (platform !== 'android' || launchArguments === undefined || Array.isArray(launchArguments)) return;
  for (const [name, value] of Object.entries(launchArguments)) {
    if (IOS_ONLY_ARGUMENTS.has(name)) {
      fail(code, `${label}.${name} is an iOS launch argument, and Android reads none of Apple's; set the device's language before the run`);
    }
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') continue;
    const problem = androidListProblem(value);
    if (problem !== undefined) fail(code, `${label}.${name} ${problem}: am start splits a list extra on commas`);
  }
}

function androidListProblem(items: readonly string[]): string | undefined {
  if (items.length === 0) return 'is an empty list, which Android reads as one empty item';
  for (const [index, item] of items.entries()) {
    if (item === '') return `item ${index} is empty`;
    if (item.includes(',')) return `item ${index} holds a comma`;
    if (item.endsWith('\\')) return `item ${index} ends in a backslash`;
  }
  return undefined;
}

export function launchArgumentList(platform: MobilePlatform, launchArguments: ResolvedLaunchArguments | undefined): readonly string[] {
  if (launchArguments === undefined) return [];
  if (isArgumentList(launchArguments)) return launchArguments;
  const spelled = platform === 'android' ? androidExtra : appleUserDefault;
  return Object.entries(launchArguments).flatMap(([name, value]) => spelled(name, value));
}

const INT32_MIN = -(2 ** 31);
const INT32_MAX = 2 ** 31 - 1;

function androidExtra(name: string, value: LaunchArgumentValue): string[] {
  if (typeof value === 'boolean') return ['--ez', name, String(value)];
  if (typeof value === 'number') return [androidNumberFlag(value), name, String(value)];
  if (typeof value === 'string') return ['--es', name, value];
  return ['--esa', name, value.join(',')];
}

function androidNumberFlag(value: number): '--ei' | '--el' | '--ef' {
  if (!Number.isInteger(value)) return '--ef';
  return value >= INT32_MIN && value <= INT32_MAX ? '--ei' : '--el';
}

const PLIST_UNQUOTED = /^[A-Za-z0-9_$/:.][A-Za-z0-9_$/:.-]*$/;

const CONTROL_OR_NON_SPACE_WHITESPACE = /[^\S ]|\p{Cc}/u;

const LAUNCH_ARGUMENTS_SHAPE = 'an array of strings or an object of argument name to string, number, boolean, or array of strings';

export function checkLaunchArguments(label: string, declared: unknown, code: Code = 'INVALID_CONFIG'): ResolvedLaunchArguments | undefined {
  if (declared === undefined) return undefined;
  if (Array.isArray(declared)) {
    const index = declared.findIndex((argument) => typeof argument !== 'string');
    if (index !== -1) {
      fail(code, `${label} must be ${LAUNCH_ARGUMENTS_SHAPE}; item ${index} is ${describe(declared[index])}`);
    }
    const nul = declared.findIndex((argument: string) => argument.includes('\u0000'));
    if (nul !== -1) fail(code, `${label} item ${nul} holds a NUL character`);
    return [...(declared as readonly string[])];
  }

  if (!isPlainObject(declared)) {
    fail(code, `${label} must be ${LAUNCH_ARGUMENTS_SHAPE}, got ${describe(declared)}`);
  }
  const entries: [string, LaunchArgumentValue][] = [];
  for (const [name, value] of Object.entries(declared)) {
    if (value === undefined) continue;
    if (name === '') fail(code, `${label} has an empty argument name`);
    if (CONTROL_OR_NON_SPACE_WHITESPACE.test(name)) {
      fail(code, `${label} argument name ${JSON.stringify(name)} must have no control characters and no whitespace other than a space`);
    }
    if (name !== name.trim()) {
      fail(code, `${label} argument name ${JSON.stringify(name)} must not start or end with a space`);
    }
    if (name.startsWith('-')) {
      fail(code, `${label} argument name ${JSON.stringify(name)} starts with a dash; remove the dash, the engine adds it`);
    }
    if (Array.isArray(value)) {
      const index = value.findIndex((item) => typeof item !== 'string');
      if (index !== -1) fail(code, `${label}.${name} must be a string, number, boolean, or array of strings; item ${index} is ${describe(value[index])}`);
    } else if (!isLaunchArgumentScalar(value)) {
      fail(code, `${label}.${name} must be a string, number, boolean, or array of strings, got ${describe(value)}`);
    }
    if (holdsNul(value)) fail(code, `${label}.${name} holds a NUL character`);
    entries.push([name, Array.isArray(value) ? [...(value as readonly string[])] : value]);
  }
  return Object.fromEntries(entries);
}

function appleUserDefault(name: string, value: LaunchArgumentValue): string[] {
  return [`-${name}`, propertyListValue(value)];
}

function propertyListValue(value: LaunchArgumentValue): string {
  if (typeof value === 'boolean') return value ? 'YES' : 'NO';
  if (typeof value === 'number' || typeof value === 'string') return plistString(String(value));
  return `(${value.map(plistString).join(', ')})`;
}

function plistString(item: string): string {
  return PLIST_UNQUOTED.test(item) && !item.startsWith('//') ? item : `"${item.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

function isLaunchArgumentScalar(value: unknown): value is string | number | boolean {
  if (typeof value === 'string' || typeof value === 'boolean') return true;
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER;
}

function holdsNul(value: LaunchArgumentValue): boolean {
  if (typeof value === 'string') return value.includes('\u0000');
  return typeof value === 'object' && value.some((item) => item.includes('\u0000'));
}

function describe(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (Array.isArray(value)) return 'an array';
  if (typeof value === 'object') {
    const name: unknown = (value as { constructor?: { name?: unknown } }).constructor?.name;
    if (isPlainObject(value) || typeof name !== 'string' || name === '') return 'an object';
    return `a ${name}`;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return String(value);
    if (Math.abs(value) > Number.MAX_SAFE_INTEGER) return 'a number beyond 2^53 - 1';
  }
  return `a ${typeof value}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function fail(code: Code, message: string): never {
  throw code === 'INVALID_CONFIG' ? new ConfigurationError(code, message) : new TestError(code, message);
}
