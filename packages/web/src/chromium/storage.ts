import { callAborted, ConfigurationError, raceAbort, withTimeout } from '@e2e-dev/core/engine';
import type { Protocol } from 'devtools-protocol';
import type { Connection, Session } from '@e2e-dev/dom/cdp';
import { isOrigin, type StorageSnapshot, type StoredOrigin as Origin } from '../storage-state.ts';
import { savedCookieParams } from './cookies.ts';
import { isDisconnectedError, isNavigationRaceError, unsupported } from './errors.ts';
import type { TargetRouter } from './targets.ts';

type Database = NonNullable<Origin['indexedDB']>[number];
type Store = Database['stores'][number];
type KeyPath = Pick<Store, 'keyPath' | 'keyPathArray'>;

declare function XPCNativeWrapper<T extends object>(value: T): T;

interface Encoded {
  id?: number;
  ref?: number;
  v?: string;
  bi?: string;
  d?: string | null;
  u?: string;
  e?: { n: string; m: string; s: string };
  r?: { p: string; f: string };
  ab?: { b: string };
  blob?: { b: string; type: string; file?: { name: string; lastModified: number } };
  ta?: { k: string; b?: string; buf?: unknown; o?: number; l?: number };
  a?: unknown[];
  o?: { k: string; v: unknown }[];
  s?: unknown[];
  m?: { k: unknown; v: unknown }[];
}

async function originStorage(origin: string, seed?: Origin): Promise<Origin | undefined> {
  if (location.origin !== origin) throw new Error('storage origin changed');
  type ViewCtor = (new (buffer: ArrayBuffer, byteOffset?: number, length?: number) => ArrayBufferView) & { readonly BYTES_PER_ELEMENT?: number };
  const arrays = new Map<string, ViewCtor>([
    ['i8', Int8Array], ['ui8', Uint8Array], ['ui8c', Uint8ClampedArray], ['i16', Int16Array], ['ui16', Uint16Array],
    ['i32', Int32Array], ['ui32', Uint32Array], ['f32', Float32Array], ['f64', Float64Array], ['bi64', BigInt64Array], ['bui64', BigUint64Array],
    ['dv', DataView],
    ...(typeof Float16Array === 'function' ? [['f16', Float16Array] as [string, ViewCtor]] : []),
  ]);
  const base64 = (bytes: Uint8Array): string => {
    let text = '';
    for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return btoa(text);
  };
  const brand = (item: object) => Object.prototype.toString.call(item).slice(8, -1);
  const fields = (item: object): [string, unknown][] => {
    const waived = Object.getOwnPropertyDescriptor(item, 'wrappedJSObject')?.get?.call(item) as object | undefined;
    if (!waived) return Object.entries(item);
    return Object.entries(waived).map(([k, v]) => [k, typeof v === 'object' && v !== null ? XPCNativeWrapper(v) : v]);
  };
  const encodeBytes = (source: ArrayBufferLike, offset?: number, length?: number) => {
    const view = new Uint8Array(source, offset, length);
    const copy = new Uint8Array(view.byteLength);
    copy.set(view);
    return base64(copy);
  };
  const members = (item: object): [unknown, unknown][] => {
    const out: [unknown, unknown][] = [];
    const add = (value: unknown, key: unknown) => { out.push([key, value]); };
    if (brand(item) === 'Map') Map.prototype.forEach.call(item, add);
    else Set.prototype.forEach.call(item, add);
    return out;
  };
  const buffer = (encoded: string) => Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0)).buffer;
  const readBlobs: (() => Promise<void>)[] = [];
  const pack = (name: 'key' | 'value', data: unknown) => {
    const uses = new Map<object, number>();
    const walked = new Set<object>();
    const countUses = (item: unknown): void => {
      if (typeof item !== 'object' || item === null) return;
      const kind = brand(item);
      if (kind === 'ArrayBuffer' || kind === 'Date') {
        uses.set(item, (uses.get(item) ?? 0) + 1);
        return;
      }
      if (ArrayBuffer.isView(item)) {
        uses.set(item.buffer, (uses.get(item.buffer) ?? 0) + 1);
        return;
      }
      if (walked.has(item)) return;
      walked.add(item);
      if (Array.isArray(item)) {
        for (let i = 0; i < item.length; i += 1) if (i in item) countUses(item[i]);
      } else if (kind === 'Map') {
        for (const [k, v] of members(item)) { countUses(k); countUses(v); }
      } else if (kind === 'Set') {
        for (const [v] of members(item)) countUses(v);
      } else if (kind === 'Object') {
        for (const [, v] of fields(item)) countUses(v);
      }
    };
    countUses(data);
    const refs = new Map<object, number>();
    let plain = true;
    const encode = (item: unknown): unknown => {
      if (item === null) return { v: 'null' };
      if (typeof item === 'string' || typeof item === 'boolean') return item;
      if (typeof item === 'number' && Number.isFinite(item) && !Object.is(item, -0)) return item;
      if (typeof item === 'object') {
        if (Object.getPrototypeOf(item) !== Object.prototype && !Array.isArray(item)) plain = false;
        const kind = brand(item);
        if (kind === 'Date') {
          const ref = refs.get(item);
          if (ref !== undefined) return { ref };
          const d = new Date(Date.prototype.getTime.call(item)).toJSON();
          if ((uses.get(item) ?? 0) <= 1) return { d };
          const id = refs.size + 1;
          refs.set(item, id);
          return { id, d };
        }
        if (kind === 'RegExp') {
          const regexp = new RegExp(item as RegExp);
          return { r: { p: regexp.source, f: regexp.flags } };
        }
        if (kind === 'Error' || kind === 'DOMException') {
          const error = item as Error;
          return { e: { n: error.name, m: error.message, s: error.stack ?? '' } };
        }
        if (kind === 'ArrayBuffer') {
          const ref = refs.get(item);
          if (ref !== undefined) return { ref };
          const b = encodeBytes(item as ArrayBuffer);
          if ((uses.get(item) ?? 0) <= 1) return { ab: { b } };
          const id = refs.size + 1;
          refs.set(item, id);
          return { id, ab: { b } };
        }
        for (const [k, ArrayType] of arrays) {
          if (kind === ArrayType.name && ArrayBuffer.isView(item)) {
            const ref = refs.get(item);
            if (ref !== undefined) return { ref };
            const shared = (uses.get(item.buffer) ?? 0) > 1;
            if (!shared && item.byteOffset === 0 && item.byteLength === item.buffer.byteLength) {
              return { ta: { k, b: encodeBytes(item.buffer, item.byteOffset, item.byteLength) } };
            }
            const id = refs.size + 1;
            refs.set(item, id);
            return { id, ta: { k, buf: encode(item.buffer), o: item.byteOffset, l: item.byteLength } };
          }
        }
        const ref = refs.get(item);
        if (ref !== undefined) {
          plain = false;
          return { ref };
        }
        const id = refs.size + 1;
        refs.set(item, id);
        if (kind === 'Blob' || kind === 'File') {
          const file = item as File;
          const blob = {
            b: '', type: file.type,
            ...(kind === 'File' ? { file: { name: file.name, lastModified: file.lastModified } } : {}),
          };
          readBlobs.push(async () => { blob.b = encodeBytes(await file.arrayBuffer()); });
          return { id, blob };
        }
        if (Array.isArray(item)) {
          const out: unknown[] = [];
          for (let i = 0; i < item.length; i += 1) {
            if (!(i in item)) {
              plain = false;
              out.push({ v: 'hole' });
            } else {
              out.push(encode(item[i]));
            }
          }
          return { id, a: out };
        }
        if (kind === 'Object') {
          return { id, o: fields(item).map(([k, value]) => ({ k, v: encode(value) })) };
        }
        if (kind === 'Map') return { id, m: members(item).map(([key, value]) => ({ k: encode(key), v: encode(value) })) };
        if (kind === 'Set') return { id, s: members(item).map(([value]) => encode(value)) };
        throw new Error(`unsupported IndexedDB value: ${kind}`);
      }
      plain = false;
      if (typeof item === 'bigint') return { bi: String(item) };
      if (typeof item === 'number') return { v: Object.is(item, -0) ? '-0' : String(item) };
      if (typeof item === 'function' || typeof item === 'symbol') return { v: String(item) };
      return { v: 'undefined' };
    };
    const encoded = encode(data);
    return plain ? { [name]: data } : { [`${name}Encoded`]: encoded };
  };
  const unpack = (data: unknown) => {
    const refs = new Map<number, unknown>();
    const decode = (item: unknown): unknown => {
      if (typeof item !== 'object' || item === null) return item;
      const tag = item as Encoded;
      if (tag.ref !== undefined) return refs.get(tag.ref);
      if (tag.v === 'null') return null;
      if (tag.v === 'undefined') return undefined;
      if (tag.v !== undefined) return Number(tag.v);
      if (tag.bi !== undefined) return BigInt(tag.bi);
      if (tag.d !== undefined) {
        const date = new Date(tag.d === null ? Number.NaN : tag.d);
        if (tag.id !== undefined) refs.set(tag.id, date);
        return date;
      }
      if (tag.u !== undefined) return new URL(tag.u);
      if (tag.r) return new RegExp(tag.r.p, tag.r.f);
      if (tag.e) return Object.assign(new Error(tag.e.m), { name: tag.e.n, stack: tag.e.s });
      if (tag.ab) {
        if (typeof tag.ab.b !== 'string') throw new Error('invalid array buffer bytes');
        const ab = buffer(tag.ab.b);
        if (tag.id !== undefined) refs.set(tag.id, ab);
        return ab;
      }
      if (tag.ta) {
        const ArrayType = arrays.get(tag.ta.k);
        if (!ArrayType) throw new Error('invalid typed array');
        const bpe = ArrayType.BYTES_PER_ELEMENT ?? 1;
        let view: ArrayBufferView;
        if (tag.ta.buf !== undefined) {
          const ab = decode(tag.ta.buf);
          if (!(ab instanceof ArrayBuffer)) throw new Error('invalid typed array buffer');
          const offset = tag.ta.o === undefined ? 0 : tag.ta.o;
          if (typeof offset !== 'number' || !Number.isInteger(offset)) throw new Error('invalid typed array bounds');
          const byteLength = tag.ta.l === undefined ? ab.byteLength - offset : tag.ta.l;
          if (typeof byteLength !== 'number' || !Number.isInteger(byteLength)) throw new Error('invalid typed array bounds');
          const inBounds = offset >= 0 && byteLength >= 0 && offset + byteLength <= ab.byteLength;
          const aligned = offset % bpe === 0 && byteLength % bpe === 0;
          if (!inBounds || !aligned) {
            throw new Error('invalid typed array bounds');
          }
          view = new ArrayType(ab, offset, ArrayType.BYTES_PER_ELEMENT === undefined ? byteLength : byteLength / bpe);
        } else {
          if (typeof tag.ta.b !== 'string') throw new Error('invalid typed array bytes');
          const ab = buffer(tag.ta.b);
          if (ab.byteLength % bpe !== 0) throw new Error('invalid typed array alignment');
          view = new ArrayType(ab);
        }
        if (tag.id !== undefined) refs.set(tag.id, view);
        return view;
      }
      const id = tag.id ?? 0;
      if (tag.blob) {
        const { b, type, file } = tag.blob;
        const bytes = buffer(b);
        const blob = file ? new File([bytes], file.name, { type, lastModified: file.lastModified }) : new Blob([bytes], { type });
        refs.set(id, blob);
        return blob;
      }
      if (tag.a) {
        const array: unknown[] = [];
        array.length = tag.a.length;
        refs.set(id, array);
        for (let i = 0; i < tag.a.length; i += 1) {
          const entry = tag.a[i];
          if (typeof entry === 'object' && entry !== null && (entry as Encoded).v === 'hole') continue;
          array[i] = decode(entry);
        }
        return array;
      }
      if (tag.s) {
        const set = new Set();
        refs.set(id, set);
        for (const value of tag.s) set.add(decode(value));
        return set;
      }
      if (tag.m) {
        const map = new Map();
        refs.set(id, map);
        for (const { k, v } of tag.m) map.set(decode(k), decode(v));
        return map;
      }
      if (tag.o) {
        const object = {};
        refs.set(id, object);
        for (const { k, v } of tag.o) Object.defineProperty(object, k, { value: decode(v), enumerable: true, writable: true, configurable: true });
        return object;
      }
      throw new Error('invalid IndexedDB record');
    };
    return decode(data);
  };
  const request = <T>(req: IDBRequest<T>): Promise<T> => new Promise((resolve, reject) => {
    req.addEventListener('success', () => resolve(req.result));
    req.addEventListener('error', () => reject(req.error));
  });
  const key = (keyPath: string | string[] | null): KeyPath => {
    if (keyPath === null) return {};
    return Array.isArray(keyPath) ? { keyPathArray: keyPath } : { keyPath };
  };
  if (seed !== undefined) {
    localStorage.clear();
    for (const { name, value } of seed.localStorage) localStorage.setItem(name, value);
    for (const db of seed.indexedDB ?? []) {
      const open = indexedDB.open(db.name, db.version);
      open.addEventListener('upgradeneeded', () => {
        for (const store of db.stores) {
          const target = open.result.createObjectStore(store.name, {
            keyPath: store.keyPathArray ?? store.keyPath ?? null, autoIncrement: store.autoIncrement,
          });
          for (const index of store.indexes) {
            target.createIndex(index.name, index.keyPathArray ?? index.keyPath!, { unique: index.unique, multiEntry: index.multiEntry });
          }
        }
      });
      const connection = await request(open);
      try {
        if (!db.stores.length) continue;
        const transaction = connection.transaction([...connection.objectStoreNames], 'readwrite');
        await new Promise<void>((resolve, reject) => {
          transaction.addEventListener('complete', () => resolve());
          transaction.addEventListener('abort', () => reject(transaction.error));
          for (const store of db.stores) {
            const target = transaction.objectStore(store.name);
            for (const record of store.records) {
              const value = 'value' in record ? record.value : unpack(record.valueEncoded);
              const id = 'key' in record ? record.key : unpack(record.keyEncoded);
              target.add(value, id as IDBValidKey | undefined);
            }
            if (store.autoIncrement && store.nextKey !== undefined) {
              const last = store.nextKey - 1;
              const taken = target.count(last);
              taken.addEventListener('success', () => {
                if (taken.result) return;
                if (store.keyPath === undefined) target.add(null, last);
                else target.add(store.keyPath.split('.').reduceRight<unknown>((value, part) => ({ [part]: value }), last));
                target.delete(last);
              });
            }
          }
        });
      } finally {
        connection.close();
      }
    }
    return;
  }

  const databases: Database[] = [];
  for (const info of await indexedDB.databases()) {
    if (info.name === undefined) throw new Error('missing database name');
    const db = await request(indexedDB.open(info.name));
    try {
      const stores = await Promise.all([...db.objectStoreNames].map(async (name): Promise<Store> => {
        const store = db.transaction(name).objectStore(name);
        const indexes = [...store.indexNames].map((indexName) => {
          const index = store.index(indexName);
          return { name: index.name, ...key(index.keyPath), multiEntry: index.multiEntry, unique: index.unique };
        });
        const [keys, values] = await Promise.all([request(store.getAllKeys()), request(store.getAll())]);
        const records = values.map((value, i) => ({
          ...(store.keyPath === null ? pack('key', keys[i]) : {}), ...pack('value', value),
        }));
        const nextKey = store.autoIncrement ? await new Promise<number | undefined>((resolve) => {
          const transaction = db.transaction(name, 'readwrite');
          const add = transaction.objectStore(name).add({});
          let generated: number | undefined;
          add.addEventListener('success', () => {
            generated = add.result as number;
            transaction.abort();
          });
          add.addEventListener('error', (event) => event.preventDefault());
          transaction.addEventListener('abort', () => resolve(generated));
          transaction.addEventListener('complete', () => resolve(undefined));
        }) : undefined;
        return { name, ...key(store.keyPath), autoIncrement: store.autoIncrement, ...(nextKey === undefined ? {} : { nextKey }), indexes, records };
      }));
      databases.push({ name: db.name, version: db.version, stores });
    } finally {
      db.close();
    }
  }
  await Promise.all(readBlobs.map((read) => read()));
  const entries = Array.from({ length: localStorage.length }, (_, i) => {
    const name = localStorage.key(i)!;
    return { name, value: localStorage.getItem(name)! };
  });
  return { origin, localStorage: entries, indexedDB: databases };
}

const worlds = new WeakMap<Session, Map<string, Promise<Protocol.Page.CreateIsolatedWorldResponse>>>();

function storageWorld(session: Session, frameId: string): Promise<Protocol.Page.CreateIsolatedWorldResponse> {
  let frames = worlds.get(session);
  if (!frames) {
    const cache = new Map<string, Promise<Protocol.Page.CreateIsolatedWorldResponse>>();
    frames = cache;
    worlds.set(session, frames);
    const off = [
      session.on('Page.frameNavigated', ({ frame }) => cache.delete(frame.id)),
      session.on('Page.frameDetached', (event) => cache.delete(event.frameId)),
      session.on('Runtime.executionContextsCleared', () => cache.clear()),
    ];
    session.onDetach(() => {
      for (const remove of off) remove();
      cache.clear();
      worlds.delete(session);
    });
  }
  let world = frames.get(frameId);
  if (!world) {
    world = session.send('Page.createIsolatedWorld', { frameId, worldName: 'e2e-storage' });
    frames.set(frameId, world);
    void world.catch(() => { if (frames.get(frameId) === world) frames.delete(frameId); });
  }
  return world;
}

class StorageOriginChanged extends Error {}

async function storageForFrame(session: Session, frameId: string, origin: string, seed?: Origin): Promise<unknown> {
  const { executionContextId } = await storageWorld(session, frameId);
  const { result, exceptionDetails } = await session.send('Runtime.callFunctionOn', {
    executionContextId, functionDeclaration: originStorage.toString(),
    arguments: [{ value: origin }, ...(seed === undefined ? [] : [{ value: seed }])],
    awaitPromise: true, returnByValue: true,
  });
  if (exceptionDetails) {
    const description = exceptionDetails.exception?.description ?? exceptionDetails.text;
    if (description.includes('storage origin changed')) {
      throw new StorageOriginChanged('the frame left the origin before its storage was read');
    }
    const kind = /unsupported IndexedDB value: (\w+)/.exec(description)?.[1];
    if (kind !== undefined) throw unsupported(`IndexedDB of ${origin} holds a ${kind}, which browser storage cannot save`);
    throw new Error('the browser could not access origin storage');
  }
  return result.value;
}

export async function exportStorageState(
  connection: Connection, browserContextId: string | undefined, openSessions: readonly Session[],
  knownOrigins: ReadonlySet<string> = new Set(), router?: TargetRouter, signal = new AbortController().signal,
): Promise<StorageSnapshot> {
  const { cookies } = await connection.root.send('Storage.getCookies', browserContextId === undefined ? {} : { browserContextId });
  const frames = new Map<string, { session: Session; id: string }>();
  const visit = async (session: Session, { frame, childFrames }: Protocol.Page.FrameTree): Promise<void> => {
    const url = URL.parse(frame.url);
    if (url && (url.protocol === 'http:' || url.protocol === 'https:') && frame.securityOrigin !== '://') {
      const storageKey = await session.send('Storage.getStorageKeyForFrame', { frameId: frame.id })
        .then((res) => res.storageKey)
        .catch(() => undefined);
      if (storageKey === `${url.origin}/`) frames.set(url.origin, { session, id: frame.id });
    }
    for (const child of childFrames ?? []) await visit(session, child);
  };
  const ignoreClosedFrame = (cause: unknown) => {
    if (connection.isClosed() || (!isDisconnectedError(cause) && !isNavigationRaceError(cause) && !(cause instanceof StorageOriginChanged))) throw cause;
  };
  for (const session of openSessions) {
    await session.send('Page.getFrameTree').then(({ frameTree }) => visit(session, frameTree)).catch(ignoreClosedFrame);
  }
  const origins: Origin[] = [];
  for (const origin of new Set([...frames.keys(), ...knownOrigins])) {
    signal.throwIfAborted();
    const frame = frames.get(origin);
    const live = frame && await storageForFrame(frame.session, frame.id, origin).catch(ignoreClosedFrame);
    const value = live ?? await backgroundStorage(connection, browserContextId, origin, router, signal);
    if (!isOrigin(value)) throw new Error('invalid origin storage returned by browser');
    if (value.localStorage.length || value.indexedDB?.length) origins.push(value);
  }
  return {
    cookies: cookies.map(({ name, value, domain, path, expires, secure, httpOnly, sameSite, partitionKey }) => ({
      name, value, domain, path, expires, secure, httpOnly, ...(sameSite === undefined ? {} : { sameSite }),
      ...(partitionKey === undefined ? {} : { partitionKey: partitionKey.topLevelSite, _crHasCrossSiteAncestor: partitionKey.hasCrossSiteAncestor }),
    })),
    origins,
  };
}

async function backgroundStorage(
  connection: Connection, browserContextId: string | undefined, origin: string, router: TargetRouter | undefined, signal: AbortSignal, seed?: Origin,
): Promise<unknown> {
  const url = new URL(origin);
  if (!/^https?:$/.test(url.protocol) || url.href !== `${url.origin}/`) throw new Error('invalid storage origin');
  if (seed && !seed.localStorage.length && !seed.indexedDB?.length) return;
  const { root } = connection;
  if (router) await raceAbort(() => router.enable(), signal, 'browser storage');
  const disconnected = new AbortController();
  const off = connection.onClose(() => disconnected.abort());
  const active = AbortSignal.any([signal, disconnected.signal]);
  const wait = <T>(work: Promise<T>) => raceAbort(work, active, 'browser storage');
  let release: (() => void) | undefined;
  const created = Promise.resolve().then(() => {
    active.throwIfAborted();
    return root.send('Target.createTarget', {
      ...(browserContextId === undefined ? {} : { browserContextId }), url: 'about:blank', background: true,
    });
  });
  try {
    const attached = router && new Promise<Protocol.Target.AttachedToTargetEvent>((resolve) => {
      release = router.claimBackground(browserContextId, created, resolve);
    });
    const { targetId } = await wait(created);
    const { sessionId } = await wait(attached ?? root.send('Target.attachToTarget', { targetId, flatten: true }));
    const session = connection.session(sessionId);
    await wait(Promise.all([
      session.send('Page.enable'),
      session.send('Network.setBypassServiceWorker', { bypass: true }).catch(() => undefined),
      session.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }),
      session.send('Runtime.runIfWaitingForDebugger'),
    ]));
    session.on('Fetch.requestPaused', ({ requestId }) => {
      void session.send('Fetch.fulfillRequest', {
        requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'text/html' }],
        body: Buffer.from('<html></html>').toString('base64'),
      }).catch(() => session.send('Fetch.failRequest', { requestId, errorReason: 'Aborted' }).catch(() => undefined));
    });
    const [navigation] = await wait(Promise.all([
      session.once('Page.frameNavigated', ({ frame }) => frame.parentId === undefined),
      session.send('Page.navigate', { url: url.href }).then(({ errorText }) => {
        if (errorText) throw new Error('storage navigation failed');
      }),
    ]));
    return await wait(storageForFrame(session, navigation.frame.id, url.origin, seed));
  } finally {
    off();
    release?.();
    const closed = created.then(({ targetId }) => withTimeout(root.send('Target.closeTarget', { targetId }), 5_000,
      () => new Error('the browser did not close the storage target in time')));
    if (active.aborted) void closed.catch(() => undefined);
    else await wait(closed);
  }
}

export async function importStorageState(
  connection: Connection, browserContextId: string | undefined, state: StorageSnapshot, router?: TargetRouter, signal = new AbortController().signal,
): Promise<void> {
  const context = browserContextId === undefined ? {} : { browserContextId };
  try {
    await raceAbort(() => connection.root.send('Storage.setCookies', {
      ...context,
      cookies: state.cookies.map(savedCookieParams),
    }), signal, 'browser storage');
    for (const entry of state.origins) await backgroundStorage(connection, browserContextId, entry.origin, router, signal, entry);
  } catch {
    if (signal.aborted) throw callAborted(signal, 'browser storage');
    throw new ConfigurationError('SESSION_INVALID', 'the browser rejected the saved storage state');
  }
}
