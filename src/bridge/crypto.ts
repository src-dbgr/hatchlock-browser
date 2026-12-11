/**
 * The session cryptography of the browser bridge (concept 4.2 and 4.3, API.md "Browser bridge"), in WebCrypto only:
 *
 *   K_h   = HKDF-SHA-256(IKM = K_p, salt = n_e || n_a, info = "hatchlock/bridge/v1/hello"   || 0x00 || I || 0x00 || O, 32)
 *   K_enc = HKDF-SHA-256(IKM = K_p, salt = n_e || n_a, info = "hatchlock/bridge/v1/session" || 0x00 || I || 0x00 || O, 32)
 *   mac   = HMAC-SHA-256(K_h, "hello" || 0x00 || I || 0x00 || O || 0x00 || pairingId || n_e || n_a)
 *   sealed message = AES-256-GCM(K_enc, nonce = dir || s as 11 bytes big-endian), 16-byte tag, no associated data
 *
 * Every key is a non-extractable CryptoKey: the extension's own code can never read K_p, K_h or K_enc back.
 */

export const NONCE_BYTES = 32;
export const KEY_BYTES = 32;
export const MAC_BYTES = 32;
export const GCM_NONCE_BYTES = 12;
export const TAG_BYTES = 16;
/** Extension to app. */
export const TO_APP = 0x01;
/** App to extension. */
export const TO_EXTENSION = 0x02;
/** The last sequence number of a session (the app's limit; a JavaScript number is exact far beyond it). */
export const MAX_SEQUENCE = 2 ** 40 - 1;

const HELLO_INFO = 'hatchlock/bridge/v1/hello';
const SESSION_INFO = 'hatchlock/bridge/v1/session';
const ASCII_PRINTABLE = /^[\x21-\x7e]+$/;

function subtle(): SubtleCrypto {
  return globalThis.crypto.subtle;
}

/** The bytes of an ASCII string; anything else is refused (all strings of the key derivation are ASCII). */
export function ascii(text: string): Uint8Array<ArrayBuffer> {
  if (!ASCII_PRINTABLE.test(text)) {
    throw new Error('not ASCII');
  }
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    out[i] = text.charCodeAt(i);
  }
  return out;
}

export function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  let length = 0;
  for (const part of parts) {
    length += part.length;
  }
  const out = new Uint8Array(length);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** {@code label || 0x00 || I || 0x00 || O}. */
export function info(label: string, instance: string, caller: string): Uint8Array<ArrayBuffer> {
  const zero = new Uint8Array(1);
  return concat(ascii(label), zero, ascii(instance), zero, ascii(caller));
}

/** {@code "hello" || 0x00 || I || 0x00 || O || 0x00 || pairingId || n_e || n_a}. */
export function transcript(instance: string, caller: string, pairingId: string, ne: Uint8Array,
  na: Uint8Array): Uint8Array<ArrayBuffer> {
  const zero = new Uint8Array(1);
  return concat(ascii('hello'), zero, ascii(instance), zero, ascii(caller), zero, ascii(pairingId), ne, na);
}

/** Imports K_p as a non-extractable HKDF base key and wipes the caller's bytes. */
export async function importPairingKey(raw: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  try {
    if (raw.length !== KEY_BYTES) {
      throw new Error('invalid pairing key');
    }
    return await subtle().importKey('raw', raw, 'HKDF', false, ['deriveKey', 'deriveBits']);
  } finally {
    raw.fill(0);
  }
}

export interface SessionKeys {
  /** K_h, for the hello MAC only. */
  readonly hello: CryptoKey;
  /** K_enc, for the sealed messages. */
  readonly session: CryptoKey;
}

function hkdf(salt: Uint8Array<ArrayBuffer>, infoBytes: Uint8Array<ArrayBuffer>): HkdfParams {
  return { name: 'HKDF', hash: 'SHA-256', salt, info: infoBytes };
}

/** Derives K_h and K_enc from K_p and both nonces, bound to the instance handle I and the canonical caller O. */
export async function deriveSessionKeys(kp: CryptoKey, ne: Uint8Array, na: Uint8Array, instance: string,
  caller: string): Promise<SessionKeys> {
  if (ne.length !== NONCE_BYTES || na.length !== NONCE_BYTES) {
    throw new Error('invalid nonce');
  }
  const salt = concat(ne, na);
  const hello = await subtle().deriveKey(hkdf(salt, info(HELLO_INFO, instance, caller)), kp,
    { name: 'HMAC', hash: 'SHA-256', length: KEY_BYTES * 8 }, false, ['sign', 'verify']);
  const session = await subtle().deriveKey(hkdf(salt, info(SESSION_INFO, instance, caller)), kp,
    { name: 'AES-GCM', length: KEY_BYTES * 8 }, false, ['encrypt', 'decrypt']);
  return { hello, session };
}

/** HKDF output bytes for one label; used by the known-answer tests only (the session never needs raw bytes). */
export async function hkdfBits(kp: CryptoKey, ne: Uint8Array, na: Uint8Array, label: 'hello' | 'session',
  instance: string, caller: string): Promise<Uint8Array> {
  const bits = await subtle().deriveBits(
    hkdf(concat(ne, na), info(label === 'hello' ? HELLO_INFO : SESSION_INFO, instance, caller)), kp, KEY_BYTES * 8);
  return new Uint8Array(bits);
}

/** Checks the app's hello MAC in constant time (WebCrypto's verify). */
export async function verifyHello(kh: CryptoKey, instance: string, caller: string, pairingId: string,
  ne: Uint8Array, na: Uint8Array, mac: Uint8Array<ArrayBuffer>): Promise<boolean> {
  if (mac.length !== MAC_BYTES) {
    return false;
  }
  return subtle().verify('HMAC', kh, mac, transcript(instance, caller, pairingId, ne, na));
}

/** The GCM nonce of message {@code s} in direction {@code dir}: one byte, then s as 11 bytes big-endian. */
export function nonce(direction: number, sequence: number): Uint8Array<ArrayBuffer> {
  if (direction !== TO_APP && direction !== TO_EXTENSION) {
    throw new Error('invalid direction');
  }
  if (!Number.isSafeInteger(sequence) || sequence < 1 || sequence > MAX_SEQUENCE) {
    throw new Error('invalid sequence number');
  }
  const out = new Uint8Array(GCM_NONCE_BYTES);
  out[0] = direction;
  let s = sequence;
  for (let i = GCM_NONCE_BYTES - 1; i >= 1; i--) {
    out[i] = s % 256;
    s = Math.floor(s / 256);
  }
  return out;
}

/** Encrypts and authenticates; ciphertext followed by the 16-byte tag. */
export async function seal(key: CryptoKey, direction: number, sequence: number,
  plaintext: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const iv = nonce(direction, sequence);
  return new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv, tagLength: TAG_BYTES * 8 }, key, plaintext));
}

/** Decrypts and authenticates; throws if the message was not sealed under this key, direction and sequence. */
export async function open(key: CryptoKey, direction: number, sequence: number,
  ciphertext: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  if (ciphertext.length < TAG_BYTES) {
    throw new Error('too short');
  }
  const iv = nonce(direction, sequence);
  return new Uint8Array(await subtle().decrypt({ name: 'AES-GCM', iv, tagLength: TAG_BYTES * 8 }, key, ciphertext));
}

export function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  return globalThis.crypto.getRandomValues(new Uint8Array(length));
}

// ------------------------------------------------------------------ base64 (standard alphabet, with padding)

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const DECODE = new Int16Array(128).fill(-1);
for (let i = 0; i < ALPHABET.length; i++) {
  DECODE[ALPHABET.charCodeAt(i)] = i;
}

export function toBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i] ?? 0;
    const b = bytes[i + 1] ?? 0;
    const c = bytes[i + 2] ?? 0;
    const n = (a << 16) | (b << 8) | c;
    out += ALPHABET.charAt((n >> 18) & 63) + ALPHABET.charAt((n >> 12) & 63)
      + (i + 1 < bytes.length ? ALPHABET.charAt((n >> 6) & 63) : '=')
      + (i + 2 < bytes.length ? ALPHABET.charAt(n & 63) : '=');
  }
  return out;
}

/**
 * Decodes standard base64 (padding required, as the app's encoder writes it) into a fresh array the caller may
 * wipe; null for anything malformed. Written by hand so that a key never passes through a binary string.
 */
export function fromBase64(text: unknown): Uint8Array<ArrayBuffer> | null {
  if (typeof text !== 'string' || text.length % 4 !== 0) {
    return null;
  }
  let padding = 0;
  if (text.endsWith('==')) {
    padding = 2;
  } else if (text.endsWith('=')) {
    padding = 1;
  }
  const out = new Uint8Array((text.length / 4) * 3 - padding);
  let at = 0;
  for (let i = 0; i < text.length; i += 4) {
    const values = [0, 0, 0, 0];
    for (let j = 0; j < 4; j++) {
      const code = text.charCodeAt(i + j);
      const last = i + 4 === text.length;
      if (code === 61 /* = */ && last && j >= 4 - padding) {
        continue;
      }
      const value = code < 128 ? (DECODE[code] ?? -1) : -1;
      if (value < 0) {
        out.fill(0);
        return null;
      }
      values[j] = value;
    }
    const n = ((values[0] ?? 0) << 18) | ((values[1] ?? 0) << 12) | ((values[2] ?? 0) << 6) | (values[3] ?? 0);
    if (at < out.length) out[at++] = (n >> 16) & 255;
    if (at < out.length) out[at++] = (n >> 8) & 255;
    if (at < out.length) out[at++] = n & 255;
  }
  return out;
}

export function hex(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) {
    out += b.toString(16).padStart(2, '0');
  }
  return out;
}
