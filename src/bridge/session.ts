/**
 * One encrypted session with one instance (concept 4.2, 4.3; API.md "Sealed messages"), on that instance's channel
 * of the relay port. `hello` checks the app's MAC; every later message is sealed with AES-256-GCM under
 * K_enc with the nonce `dir || s`, and each direction accepts only the next sequence number. Any failure (a clear
 * answer, a wrong sequence number, a message that does not open, a malformed frame) ends the session and closes
 * its channel (the relay detaches that instance alone), so the app ends its side as well; the next request opens a
 * new session. The session keys are bound to the instance, so a message of another instance never opens here.
 */

import {
  MAX_SEQUENCE, NONCE_BYTES, TO_APP, TO_EXTENSION, deriveSessionKeys, fromBase64, open, randomBytes, seal,
  toBase64, verifyHello,
} from './crypto';
import { parseSecretFrame, requestFrame, SECRET_FRAME, type SecretValue } from './frames';
import {
  BridgeFailure, PROTOCOL, ROGUE, errorCode, isObject, throwIfError, type InstancePort, type Message,
} from './relay';

export const INSTANCE_HANDLE = /^[0-9a-f]{16}$/;
export const PAIRING_ID = /^[0-9a-f]{32}$/;

/** A sealed answer: JSON, or a secret whose plaintext the caller must wipe with `wipe()` after use. */
export type SealedAnswer =
  | { readonly kind: 'json'; readonly message: Message }
  | { readonly kind: 'secret'; readonly secret: SecretValue; wipe(): void };

const decoder = new TextDecoder('utf-8', { fatal: true });
const encoder = new TextEncoder();

export class Session {
  private sent = 0;
  private received = 0;
  private ended = false;
  private chain: Promise<unknown> = Promise.resolve();

  private constructor(private readonly port: InstancePort, private key: CryptoKey | null,
    readonly instance: string) {
    port.onClose(() => this.end());
  }

  /**
   * Opens a session: sends `hello` with a fresh nonce n_e, derives K_h and K_enc from the answer's n_a and checks
   * the MAC. A clear error answer rejects with its code (UNPAIRED, NO_ACCESS, LOCKED, WRONG_INSTANCE …); a MAC that
   * does not verify with ROGUE ("This is not your Hatchlock") and closes the port.
   */
  static async open(port: InstancePort, kp: CryptoKey, pairingId: string, instance: string,
    caller: string): Promise<Session> {
    if (!INSTANCE_HANDLE.test(instance) || !PAIRING_ID.test(pairingId) || port.instance !== instance) {
      throw new BridgeFailure(PROTOCOL);
    }
    const ne = randomBytes(NONCE_BYTES);
    const answer = await port.request({ type: 'hello', pairingId, instance, nonce: toBase64(ne) });
    throwIfError(answer);
    const na = fromBase64(answer.nonce);
    const mac = fromBase64(answer.mac);
    if (answer.type !== 'hello' || na === null || na.length !== NONCE_BYTES || mac === null) {
      port.close();
      throw new BridgeFailure(PROTOCOL);
    }
    const keys = await deriveSessionKeys(kp, ne, na, instance, caller);
    if (!(await verifyHello(keys.hello, instance, caller, pairingId, ne, na, mac))) {
      port.close();
      throw new BridgeFailure(ROGUE);
    }
    return new Session(port, keys.session, instance);
  }

  get alive(): boolean {
    return !this.ended && !this.port.closed;
  }

  /** Sends one sealed request; requests of one session run one after the other, so sequence numbers stay in order. */
  request(message: Message): Promise<SealedAnswer> {
    const next = this.chain.then(() => this.exchange(encoder.encode(JSON.stringify(message))));
    this.chain = next.catch(() => undefined);
    return next;
  }

  /**
   * Sends one sealed request frame (API.md "Saving and generating"): the JSON head, then `value` as bytes, so a
   * password never becomes JSON. The frame and `value` are wiped once sealed (the caller's array included).
   */
  requestWithValue(head: Message, value: Uint8Array): Promise<SealedAnswer> {
    const next = this.chain.then(() => {
      const frame = requestFrame(encoder.encode(JSON.stringify(head)), value);
      value.fill(0);
      return this.exchange(frame);
    });
    this.chain = next.catch(() => undefined);
    return next;
  }

  /** Ends the session and closes its port; the app ends its side when the connection closes. */
  end(): void {
    if (this.ended) {
      return;
    }
    this.ended = true;
    this.key = null; // a non-extractable CryptoKey cannot be wiped; drop the only reference
    this.port.close();
  }

  private fail(code: string): never {
    this.end();
    throw new BridgeFailure(code);
  }

  private async exchange(plaintext: Uint8Array<ArrayBuffer>): Promise<SealedAnswer> {
    const key = this.key;
    if (this.ended || key === null) {
      plaintext.fill(0);
      throw new BridgeFailure('SESSION_ENDED');
    }
    if (this.sent >= MAX_SEQUENCE) {
      plaintext.fill(0);
      this.fail('SESSION_ENDED');
    }
    const s = ++this.sent;
    let ciphertext: Uint8Array;
    try {
      ciphertext = await seal(key, TO_APP, s, plaintext);
    } finally {
      plaintext.fill(0);
    }
    const answer = await this.port.request({ s, c: toBase64(ciphertext) });
    if (typeof answer.type === 'string') {
      // a clear answer during a session: the app ended it (LOCKED, OTHER_VAULT, UNPAIRED, SESSION_ENDED …)
      this.fail(errorCode(answer) ?? PROTOCOL);
    }
    const keys = Object.keys(answer);
    const sequence = answer.s;
    const sealed = fromBase64(answer.c);
    if (keys.length !== 2 || typeof sequence !== 'number' || sequence !== this.received + 1 || sealed === null) {
      this.fail('SESSION_ENDED'); // replayed, reordered, dropped or malformed
    }
    let opened: Uint8Array<ArrayBuffer>;
    try {
      opened = await open(key, TO_EXTENSION, sequence, sealed);
    } catch {
      this.fail('SESSION_ENDED'); // another key, truncated or altered
    }
    this.received = sequence;
    if (opened[0] === SECRET_FRAME) {
      const secret = parseSecretFrame(opened);
      if (secret === null) {
        opened.fill(0);
        this.fail(PROTOCOL);
      }
      return { kind: 'secret', secret, wipe: () => opened.fill(0) };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(decoder.decode(opened));
    } catch {
      parsed = null;
    } finally {
      opened.fill(0);
    }
    if (!isObject(parsed)) {
      this.fail(PROTOCOL);
    }
    return { kind: 'json', message: parsed };
  }
}
