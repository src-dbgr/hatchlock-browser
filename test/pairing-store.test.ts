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
  it('keeps K_p as a non-extractable CryptoKey in IndexedDB and only the id in storage.local', async () => {
    const local = memoryArea();
    const store = browserPairingStore(new IDBFactory(), local);
    expect(await store.load()).toBeNull();
    const key = await importPairingKey(new Uint8Array(32).fill(1));
    await store.save({ pairingId: ID, key });
    expect(local.items).toEqual({ pairingId: ID });
    const loaded = await store.load();
    expect(loaded?.pairingId).toBe(ID);
    expect(loaded?.key.extractable).toBe(false);
    expect(loaded?.key.algorithm.name).toBe('HKDF');
    await store.clear();
    expect(await store.load()).toBeNull();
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
