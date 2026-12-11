import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import { importPairingKey } from '../src/bridge/crypto';
import { browserPairingStore, type LocalArea } from '../src/bridge/pairing-store';

function memoryArea(): LocalArea & { items: Record<string, unknown> } {
  const area = {
    items: {} as Record<string, unknown>,
    get: async (key: string) => (key in area.items ? { [key]: area.items[key] } : {}),
    set: async (items: Record<string, unknown>) => {
      Object.assign(area.items, items);
    },
    remove: async (key: string) => {
      delete area.items[key];
    },
  };
  return area;
}

const ID = '00112233445566778899aabbccddeeff';

describe('pairing store', () => {
  it('keeps K_p as a non-extractable CryptoKey and the pairing id in IndexedDB, nothing in storage.local', async () => {
    const local = memoryArea();
    const store = browserPairingStore(new IDBFactory(), local);
    expect(await store.load()).toBeNull();
    const key = await importPairingKey(new Uint8Array(32).fill(1));
    await store.save({ pairingId: ID, key });
    expect(local.items).toEqual({});
    const loaded = await store.load();
    expect(loaded?.pairingId).toBe(ID);
    expect(loaded?.key.extractable).toBe(false);
    expect(loaded?.key.algorithm.name).toBe('HKDF');
    await store.clear();
    expect(await store.load()).toBeNull();
    expect(local.items).toEqual({});
  });

  it('moves a pairing id that an earlier version kept in storage.local, once, and deletes it there', async () => {
    const local = memoryArea();
    const factory = new IDBFactory();
    const store = browserPairingStore(factory, local);
    const key = await importPairingKey(new Uint8Array(32).fill(2));
    await store.save({ pairingId: ID, key });
    // the layout of an earlier version: the key in IndexedDB, the id in storage.local only
    await new Promise<void>((resolve, reject) => {
      const open = factory.open('hatchlock', 1);
      open.onsuccess = () => {
        const tx = open.result.transaction('keys', 'readwrite');
        tx.objectStore('keys').delete('pairingId');
        tx.oncomplete = () => {
          open.result.close();
          resolve();
        };
        tx.onerror = () => reject(new Error('idb'));
      };
    });
    local.items.pairingId = ID;
    expect((await store.load())?.pairingId).toBe(ID);
    expect(local.items).toEqual({});
    // and from IndexedDB from now on
    expect((await browserPairingStore(factory, memoryArea()).load())?.pairingId).toBe(ID);
  });

  it('drops a malformed legacy id', async () => {
    const local = memoryArea();
    local.items.pairingId = 'x';
    expect(await browserPairingStore(new IDBFactory(), local).load()).toBeNull();
    expect(local.items).toEqual({});
  });

  it('refuses an extractable key or a malformed id', async () => {
    const store = browserPairingStore(new IDBFactory(), memoryArea());
    const hkdfKey = await crypto.subtle.importKey('raw', new Uint8Array(32), 'HKDF', false, ['deriveKey']);
    const aes = await crypto.subtle.importKey('raw', new Uint8Array(32), 'AES-GCM', true, ['encrypt']);
    await expect(store.save({ pairingId: 'x', key: hkdfKey })).rejects.toThrow();
    await expect(store.save({ pairingId: ID, key: aes })).rejects.toThrow();
  });
});
