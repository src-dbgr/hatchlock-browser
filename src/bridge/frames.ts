/**
 * The plaintext of a sealed answer (API.md "Sealed messages"): JSON if it begins with '{', a secret frame if it
 * begins with 0x00: 0x00, then two fields of a 4-byte big-endian length and their bytes, `what` (ASCII) and the
 * value (UTF-8).
 */

export const SECRET_FRAME = 0x00;

export interface SecretValue {
  readonly what: string;
  /** A view into the plaintext; the caller wipes the plaintext once it has used the value. */
  readonly value: Uint8Array;
}

function lengthAt(bytes: Uint8Array, at: number): number {
  if (at + 4 > bytes.length) {
    return -1;
  }
  return (((bytes[at] ?? 0) << 24) >>> 0) + ((bytes[at + 1] ?? 0) << 16) + ((bytes[at + 2] ?? 0) << 8)
    + (bytes[at + 3] ?? 0);
}

/** Parses a secret frame; null if it is malformed (wrong first byte, lengths that do not add up, bytes after it). */
export function parseSecretFrame(plaintext: Uint8Array): SecretValue | null {
  if (plaintext.length < 9 || plaintext[0] !== SECRET_FRAME) {
    return null;
  }
  const whatLength = lengthAt(plaintext, 1);
  if (whatLength < 1 || whatLength > 16 || 5 + whatLength + 4 > plaintext.length) {
    return null;
  }
  let what = '';
  for (let i = 5; i < 5 + whatLength; i++) {
    const c = plaintext[i] ?? 0;
    if (c < 0x21 || c > 0x7e) {
      return null;
    }
    what += String.fromCharCode(c);
  }
  const valueAt = 5 + whatLength + 4;
  const valueLength = lengthAt(plaintext, 5 + whatLength);
  if (valueLength < 0 || valueAt + valueLength !== plaintext.length) {
    return null;
  }
  return { what, value: plaintext.subarray(valueAt, valueAt + valueLength) };
}

/** Builds a secret frame (tests and the fake app). */
export function secretFrame(what: string, value: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(1 + 4 + what.length + 4 + value.length);
  const view = new DataView(out.buffer);
  out[0] = SECRET_FRAME;
  view.setUint32(1, what.length);
  for (let i = 0; i < what.length; i++) {
    out[5 + i] = what.charCodeAt(i);
  }
  view.setUint32(5 + what.length, value.length);
  out.set(value, 9 + what.length);
  return out;
}

/**
 * A request frame (API.md "Saving and generating"): 0x00, a 4-byte big-endian length and the JSON head (UTF-8), a
 * 4-byte big-endian length and the value (UTF-8). Only `save` is sent as a frame; the caller wipes the result.
 */
export function requestFrame(head: Uint8Array, value: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(1 + 4 + head.length + 4 + value.length);
  const view = new DataView(out.buffer);
  out[0] = SECRET_FRAME;
  view.setUint32(1, head.length);
  out.set(head, 5);
  view.setUint32(5 + head.length, value.length);
  out.set(value, 9 + head.length);
  return out;
}
