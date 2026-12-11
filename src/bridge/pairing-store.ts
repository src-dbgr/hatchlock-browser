/**
 * Where the extension keeps its pairing (concept 4.1, 8): K_p as a non-extractable CryptoKey in the extension's
 * IndexedDB (structured-cloneable, so its bytes never pass through the extension's code again), and the pairing id
 * in `storage.local`. Nothing goes to `storage.sync`, so a pairing never follows the browser account to another
 * machine. Passwords, codes and candidate lists are never stored anywhere.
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
  const db = await openDb(factory);
  try {
    const tx = db.transaction(STORE, mode);
    const done = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('IndexedDB'));
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB'));
    });
    const result = await request(action(tx.objectStore(STORE)));
    await done;
    return result;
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
      const ids = await local.get(ID_NAME);
      const pairingId = ids[ID_NAME];
      if (typeof pairingId !== 'string' || !PAIRING_ID.test(pairingId)) {
        return null;
      }
      const key = await withStore<unknown>(factory, 'readonly', (store) => store.get(KEY_NAME));
      return isPairingKey(key) ? { pairingId, key } : null;
    },
    async save(pairing) {
      if (!PAIRING_ID.test(pairing.pairingId) || !isPairingKey(pairing.key)) {
        throw new Error('invalid pairing');
      }
      await withStore(factory, 'readwrite', (store) => store.put(pairing.key, KEY_NAME));
      await local.set({ [ID_NAME]: pairing.pairingId });
    },
    async clear() {
      await local.remove(ID_NAME);
      await withStore(factory, 'readwrite', (store) => store.delete(KEY_NAME));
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
