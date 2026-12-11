/**
 * Where the extension keeps its pairing (concept 4.1, 8): K_p as a non-extractable CryptoKey in the extension's
 * IndexedDB (structured-cloneable, so its bytes never pass through the extension's code again), and the pairing id
 * beside it. Both are in the extension origin's IndexedDB, which content scripts cannot open: `storage.local` is
 * readable by any content script of the extension, and while the inline menu is on one runs in every http(s)
 * page, so a compromised page renderer could read it. Earlier versions kept the id in `storage.local`; it is moved
 * once, on the first load, and deleted there. Nothing goes to `storage.sync`, so a pairing never follows the
 * browser account to another machine. Passwords, codes and candidate lists are never stored anywhere.
 */

import { PAIRING_ID } from './session';

export interface Pairing {
  readonly pairingId: string;
  readonly key: CryptoKey;
}

export interface PairingStore {
  load(): Promise<Pairing | null>;
  save(pairing: Pairing): Promise<void>;
  clear(): Promise<void>;
}

/** The part of `storage.local` the store uses. */
export interface LocalArea {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(key: string): Promise<void>;
}

const DB_NAME = 'hatchlock';
const DB_VERSION = 1;
const STORE = 'keys';
const KEY_NAME = 'pairing';
const ID_NAME = 'pairingId';

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB'));
  });
}

function openDb(factory: IDBFactory): Promise<IDBDatabase> {
  const req = factory.open(DB_NAME, DB_VERSION);
  req.onupgradeneeded = () => {
    if (!req.result.objectStoreNames.contains(STORE)) {
      req.result.createObjectStore(STORE);
    }
  };
  return request(req);
}

async function withStore<T>(factory: IDBFactory, mode: IDBTransactionMode,
  action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const [result] = await withRequests<T>(factory, mode, (store) => [action(store)]);
  return result as T;
}

/** Several requests in one transaction: all of them or none. */
async function withRequests<T>(factory: IDBFactory, mode: IDBTransactionMode,
  actions: (store: IDBObjectStore) => IDBRequest<T>[]): Promise<T[]> {
  const db = await openDb(factory);
  try {
    const tx = db.transaction(STORE, mode);
    const done = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('IndexedDB'));
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB'));
    });
    const results = await Promise.all(actions(tx.objectStore(STORE)).map((r) => request(r)));
    await done;
    return results;
  } finally {
    db.close();
  }
}

function isPairingKey(value: unknown): value is CryptoKey {
  return typeof CryptoKey !== 'undefined' && value instanceof CryptoKey && !value.extractable
    && value.algorithm.name === 'HKDF';
}

export function browserPairingStore(factory: IDBFactory, local: LocalArea): PairingStore {
  return {
    async load() {
      const [key, stored] = await withRequests<unknown>(factory, 'readonly', (store) => [store.get(KEY_NAME),
        store.get(ID_NAME)]);
      let pairingId: unknown = stored;
      if (pairingId === undefined) {
        // an earlier version kept the id in storage.local: move it here once
        const legacy = (await local.get(ID_NAME))[ID_NAME];
        if (typeof legacy === 'string' && PAIRING_ID.test(legacy) && isPairingKey(key)) {
          await withStore(factory, 'readwrite', (store) => store.put(legacy, ID_NAME));
          pairingId = legacy;
        }
        if (legacy !== undefined) {
          await local.remove(ID_NAME);
        }
      }
      if (typeof pairingId !== 'string' || !PAIRING_ID.test(pairingId)) {
        return null;
      }
      return isPairingKey(key) ? { pairingId, key } : null;
    },
    async save(pairing) {
      if (!PAIRING_ID.test(pairing.pairingId) || !isPairingKey(pairing.key)) {
        throw new Error('invalid pairing');
      }
      await withRequests<IDBValidKey>(factory, 'readwrite', (store) => [store.put(pairing.key, KEY_NAME),
        store.put(pairing.pairingId, ID_NAME)]);
      await local.remove(ID_NAME);
    },
    async clear() {
      await local.remove(ID_NAME);
      await withRequests<undefined>(factory, 'readwrite', (store) => [store.delete(KEY_NAME), store.delete(ID_NAME)]);
    },
  };
}

/** A store in memory (tests). */
export function memoryPairingStore(): PairingStore & { current: Pairing | null } {
  const store = {
    current: null as Pairing | null,
    load: () => Promise.resolve(store.current),
    save: (pairing: Pairing) => {
      store.current = pairing;
      return Promise.resolve();
    },
    clear: () => {
      store.current = null;
      return Promise.resolve();
    },
  };
  return store;
}
