import { ConfigurationError } from '@e2e-dev/core/engine';
import { isExpiry } from './cookies.ts';

const STATE_FORMAT = 'playwright-storage-state';

interface StoredCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
  partitionKey?: string;
  _crHasCrossSiteAncestor?: boolean;
}

interface KeyPath {
  keyPath?: string;
  keyPathArray?: string[];
}

interface Store extends KeyPath {
  name: string;
  autoIncrement: boolean;
  nextKey?: number;
  indexes: (KeyPath & { name: string; unique: boolean; multiEntry: boolean })[];
  records: { key?: unknown; keyEncoded?: unknown; value?: unknown; valueEncoded?: unknown }[];
}

interface Database {
  name: string;
  version: number;
  stores: Store[];
}

export interface StoredOrigin {
  origin: string;
  localStorage: { name: string; value: string }[];
  indexedDB?: Database[];
}

export interface StorageSnapshot {
  cookies: StoredCookie[];
  origins: StoredOrigin[];
}

export function serializeStorageState(state: StorageSnapshot): Blob {
  return new Blob([JSON.stringify({ format: STATE_FORMAT, version: 2, state })], { type: 'application/json' });
}

export function parseStorageState(data: string, options?: { readonly allowOpfs?: boolean }): StorageSnapshot {
  let envelope: unknown;
  try {
    envelope = JSON.parse(data);
  } catch {
    throw new ConfigurationError('SESSION_INVALID', 'the stored browser storage is not JSON');
  }
  const { format, version, state } = (typeof envelope === 'object' && envelope !== null ? envelope : {}) as { format?: unknown; version?: unknown; state?: unknown };
  if (format !== STATE_FORMAT || (version !== 1 && version !== 2)) {
    throw new ConfigurationError('SESSION_INVALID', 'unsupported browser storage format or version');
  }
  if (!isStorageState(state, options?.allowOpfs ?? true)) throw new ConfigurationError('SESSION_INVALID', 'the stored storage is not a storage-state object');
  return state;
}

function isStorageState(data: unknown, allowOpfs: boolean): data is StorageSnapshot {
  if (!isRecord(data)) return false;
  const { cookies, origins } = data;
  return Array.isArray(cookies) && cookies.every(isCookie) && Array.isArray(origins) && origins.every((entry) => isOrigin(entry, allowOpfs));
}

const SAME_SITE: ReadonlySet<unknown> = new Set(['Strict', 'Lax', 'None']);

function isCookie(cookie: unknown): boolean {
  if (!isRecord(cookie)) return false;
  const { name, value, domain, path, expires, httpOnly, secure, sameSite, partitionKey, _crHasCrossSiteAncestor } = cookie;
  return (
    typeof name === 'string' &&
    typeof value === 'string' &&
    typeof domain === 'string' &&
    typeof path === 'string' &&
    (expires === undefined || isExpiry(expires)) &&
    (httpOnly === undefined || typeof httpOnly === 'boolean') &&
    (secure === undefined || typeof secure === 'boolean') &&
    (sameSite === undefined || SAME_SITE.has(sameSite)) &&
    (partitionKey === undefined || typeof partitionKey === 'string') &&
    (_crHasCrossSiteAncestor === undefined || typeof _crHasCrossSiteAncestor === 'boolean')
  );
}

export function isOrigin(entry: unknown, allowOpfs = true): entry is StoredOrigin {
  if (!isRecord(entry)) return false;
  const { origin, localStorage, indexedDB, opfs } = entry;
  return (
    typeof origin === 'string' &&
    (allowOpfs || opfs === undefined || (Array.isArray(opfs) && opfs.length === 0)) &&
    Array.isArray(localStorage) &&
    localStorage.every((item) => isRecord(item) && typeof item['name'] === 'string' && typeof item['value'] === 'string') &&
    (indexedDB === undefined || everyOf(indexedDB, isDatabase))
  );
}

function isDatabase(entry: unknown): boolean {
  if (!isRecord(entry)) return false;
  const { name, version, stores } = entry;
  return typeof name === 'string' && typeof version === 'number' && Number.isInteger(version) && version > 0 && everyOf(stores, isStore);
}

function isStore(entry: unknown): boolean {
  return (
    isRecord(entry) &&
    typeof entry['name'] === 'string' &&
    typeof entry['autoIncrement'] === 'boolean' &&
    (entry['nextKey'] === undefined || isNextKey(entry['nextKey'])) &&
    isKeyPath(entry) &&
    everyOf(entry['records'], isRecord) &&
    everyOf(entry['indexes'], (index) => isRecord(index) && typeof index['name'] === 'string' && typeof index['multiEntry'] === 'boolean' && typeof index['unique'] === 'boolean' && isKeyPath(index))
  );
}

function isNextKey(value: unknown): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 2 ** 53;
}

function isKeyPath(entry: Readonly<Record<string, unknown>>): boolean {
  const { keyPath, keyPathArray } = entry;
  return (keyPath === undefined || typeof keyPath === 'string') && (keyPathArray === undefined || everyOf(keyPathArray, (part) => typeof part === 'string'));
}

function everyOf(value: unknown, check: (item: unknown) => boolean): boolean {
  return Array.isArray(value) && value.every(check);
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
