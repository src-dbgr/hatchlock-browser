import { createCipheriv } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  TO_APP, TO_EXTENSION, deriveSessionKeys, fromBase64, hex, hkdfBits, importPairingKey, info, nonce, open, seal,
  toBase64, transcript, verifyHello,
} from '../src/bridge/crypto';

/** The known answers of API.md "Session keys and MAC" (the app's SessionKeysTest). */
const INSTANCE = '0123456789abcdef';
const CALLER = 'chromium:abcdefghijklmnopabcdefghijklmnop';
const PAIRING = '00112233445566778899aabbccddeeff';
const K_H = 'd118b6de74c3b58cbde0d570322af283c0bddf473223df80dc18e18952fb284b';
const K_ENC = 'f2fbd58be3a1a409b043586b3c055d17ffd7779922dde6d58a15ea39ed670022';
const MAC = 'ebbbf5524070b9f2510dfbfc58ed21980c709d1cbcb83ce95f055f31ec5b51d4';

function range(from: number, length = 32): Uint8Array<ArrayBuffer> {
  return Uint8Array.from({ length }, (_, i) => from + i);
}

function unhex(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(text.match(/../g)!.map((b) => parseInt(b, 16)));
}

const kp = () => importPairingKey(range(0));

describe('session keys (API.md known answers)', () => {
  it('derives K_h and K_enc as the app does', async () => {
    const key = await kp();
    expect(hex(await hkdfBits(key, range(32), range(64), 'hello', INSTANCE, CALLER))).toBe(K_H);
    expect(hex(await hkdfBits(key, range(32), range(64), 'session', INSTANCE, CALLER))).toBe(K_ENC);
  });

  it('computes the hello MAC of the vector with the non-extractable K_h', async () => {
    const keys = await deriveSessionKeys(await kp(), range(32), range(64), INSTANCE, CALLER);
    expect(keys.hello.extractable).toBe(false);
    expect(keys.session.extractable).toBe(false);
    const mac = new Uint8Array(await crypto.subtle.sign('HMAC', keys.hello,
      transcript(INSTANCE, CALLER, PAIRING, range(32), range(64))));
    expect(hex(mac)).toBe(MAC);
    expect(await verifyHello(keys.hello, INSTANCE, CALLER, PAIRING, range(32), range(64), unhex(MAC))).toBe(true);
  });

  it('refuses a MAC that is wrong in any bit, or for another pairing, instance or caller', async () => {
    const keys = await deriveSessionKeys(await kp(), range(32), range(64), INSTANCE, CALLER);
    const bad = unhex(MAC);
    bad[31]! ^= 1;
    expect(await verifyHello(keys.hello, INSTANCE, CALLER, PAIRING, range(32), range(64), bad)).toBe(false);
    expect(await verifyHello(keys.hello, INSTANCE, CALLER, 'ffffffffffffffffffffffffffffffff', range(32), range(64),
      unhex(MAC))).toBe(false);
    expect(await verifyHello(keys.hello, INSTANCE, CALLER, PAIRING, range(32), range(64), unhex(MAC).slice(0, 31)))
      .toBe(false);
    const other = await deriveSessionKeys(await kp(), range(32), range(64), 'fedcba9876543210', CALLER);
    expect(await verifyHello(other.hello, INSTANCE, CALLER, PAIRING, range(32), range(64), unhex(MAC))).toBe(false);
    const gecko = await deriveSessionKeys(await kp(), range(32), range(64), INSTANCE, 'gecko:x@example.org');
    expect(await verifyHello(gecko.hello, INSTANCE, CALLER, PAIRING, range(32), range(64), unhex(MAC))).toBe(false);
  });

  it('K_enc seals exactly as the vector key does (non-extractable, compared through the cipher)', async () => {
    const keys = await deriveSessionKeys(await kp(), range(32), range(64), INSTANCE, CALLER);
    const plaintext = new TextEncoder().encode('{"type":"ok"}');
    const mine = await seal(keys.session, TO_APP, 1, plaintext);
    const cipher = createCipheriv('aes-256-gcm', unhex(K_ENC), nonce(TO_APP, 1));
    const reference = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
    expect(hex(mine)).toBe(reference.toString('hex'));
  });

  it('builds info and transcript from ASCII with zero separators, and refuses anything else', () => {
    expect(hex(info('a', 'b', 'c'))).toBe('610062' + '0063');
    expect(() => info('hatchlock/bridge/v1/hello', 'ä', CALLER)).toThrow();
    expect(() => transcript('', CALLER, PAIRING, range(32), range(64))).toThrow();
  });

  it('imports K_p as a non-extractable HKDF key and wipes the bytes', async () => {
    const raw = range(0);
    const key = await importPairingKey(raw);
    expect(key.extractable).toBe(false);
    expect(key.algorithm.name).toBe('HKDF');
    expect([...raw].every((b) => b === 0)).toBe(true);
    await expect(crypto.subtle.exportKey('raw', key)).rejects.toThrow();
    await expect(importPairingKey(range(0, 31))).rejects.toThrow();
  });
});

describe('AES-256-GCM with the direction and sequence nonce', () => {
  it('matches the GCM specification vectors for AES-256 (test cases 13 and 14)', async () => {
    const key = await crypto.subtle.importKey('raw', new Uint8Array(32), 'AES-GCM', false, ['encrypt']);
    const iv = new Uint8Array(12);
    const empty = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new Uint8Array(0)));
    expect(hex(empty)).toBe('530f8afbc74536b9a963b4f1c4cb738b');
    const block = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new Uint8Array(16)));
    expect(hex(block)).toBe('cea7403d4d606b6e074ec5d3baf39d18' + 'd0d1c8a799996bf0265b98b5d48ab919');
  });

  it('puts the direction first and the sequence as 11 bytes big-endian', () => {
    expect(hex(nonce(TO_APP, 1))).toBe('010000000000000000000001');
    expect(hex(nonce(TO_EXTENSION, 0x0102030405))).toBe('020000000000000102030405');
    expect(hex(nonce(TO_EXTENSION, 2 ** 40 - 1))).toBe('02000000000000ffffffffff');
    expect(() => nonce(TO_APP, 0)).toThrow();
    expect(() => nonce(TO_APP, 2 ** 40)).toThrow();
    expect(() => nonce(TO_APP, 1.5)).toThrow();
    expect(() => nonce(0x03, 1)).toThrow();
  });

  it('opens only under the same key, direction and sequence', async () => {
    const keys = await deriveSessionKeys(await kp(), range(32), range(64), INSTANCE, CALLER);
    const other = await deriveSessionKeys(await kp(), range(33), range(64), INSTANCE, CALLER);
    const sealed = await seal(keys.session, TO_EXTENSION, 5, new TextEncoder().encode('hello'));
    expect(new TextDecoder().decode(await open(keys.session, TO_EXTENSION, 5, sealed))).toBe('hello');
    await expect(open(keys.session, TO_EXTENSION, 6, sealed)).rejects.toThrow();
    await expect(open(keys.session, TO_APP, 5, sealed)).rejects.toThrow();
    await expect(open(other.session, TO_EXTENSION, 5, sealed)).rejects.toThrow();
    const altered = sealed.slice();
    altered[0]! ^= 1;
    await expect(open(keys.session, TO_EXTENSION, 5, altered)).rejects.toThrow();
    await expect(open(keys.session, TO_EXTENSION, 5, sealed.slice(0, 15))).rejects.toThrow();
  });
});

describe('base64', () => {
  it('round-trips and matches the standard encoder', () => {
    for (let length = 0; length < 40; length++) {
      const bytes = range(200, length).map((b) => b % 256);
      expect(toBase64(bytes)).toBe(Buffer.from(bytes).toString('base64'));
      expect([...fromBase64(toBase64(bytes))!]).toEqual([...bytes]);
    }
  });

  it('refuses malformed input', () => {
    expect(fromBase64('abc')).toBeNull();
    expect(fromBase64('ab=c')).toBeNull();
    expect(fromBase64('a=bc')).toBeNull();
    expect(fromBase64('ab-_')).toBeNull();
    expect(fromBase64('äbcd')).toBeNull();
    expect(fromBase64(42)).toBeNull();
  });
});
