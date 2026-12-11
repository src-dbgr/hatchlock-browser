/**
 * The known-answer vectors of the bridge (test/vectors/bridge-vectors.json, format in bridge-vectors.md beside it),
 * written by the app's BridgeVectorsTest from the app's implementation; the app's repository holds the same file.
 * Every vector is checked against this implementation: the key derivation and hello MAC, the nonces, sealing and
 * opening, the secret frame, the pairing key of the `paired` answer, a whole exchange from `pair.begin` to `unpair`
 * byte for byte, and every message the extension must refuse.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Bridge } from '../src/bridge/bridge';
import {
  TO_APP, concat, deriveSessionKeys, fromBase64, hex, hkdfBits, importPairingKey, info, nonce, open, seal,
  toBase64, transcript as helloTranscript, verifyHello,
} from '../src/bridge/crypto';
import { parseSecretFrame, secretFrame } from '../src/bridge/frames';
import { memoryPairingStore } from '../src/bridge/pairing-store';
import { BridgeFailure, RelayPort, type NativePort } from '../src/bridge/relay';
import { Session } from '../src/bridge/session';
import type { PageInfo } from '../src/shared/messages';

interface KeyVector {
  name: string; pairingKey: string; extensionNonce: string; appNonce: string; instance: string; caller: string;
  pairingId: string; salt: string; helloInfo: string; sessionInfo: string; transcript: string; helloKey: string;
  sessionKey: string; mac: string;
}
interface SealedVector {
  name: string; key: string; direction: number; sequence: number; nonce: string; plaintext: string; sealed: string;
  envelope: string;
}
interface Step {
  name: string; appRandom: string[]; request: string; answer: string; extensionRandom?: string; sequence?: number;
  requestPlaintext?: string; answerPlaintext?: string;
}
interface SessionEnd {
  name: string; receiver: 'app' | 'extension'; afterStep: number; message: string; expect?: string;
}
interface Vectors {
  keys: KeyVector[];
  nonces: { direction: number; sequence: number; nonce: string }[];
  invalidNonces: { name: string; direction: number; sequence: number; checkedBy: string[] }[];
  sealed: SealedVector[];
  rejected: { name: string; key: string; direction: number; sequence: number; sealed: string }[];
  frames: { name: string; what: string; value: string; frame: string }[];
  malformedFrames: { name: string; frame: string }[];
  pairingKeys: { name: string; key: string; bytes: string }[];
  invalidPairingKeys: { name: string; key: string }[];
  transcript: {
    instance: string; caller: string; pairingId: string; pairingKey: string; extensionNonce: string;
    appNonce: string; sessionKey: string; steps: Step[];
  };
  sessionEnds: SessionEnd[];
}

const FILE = new URL('./vectors/bridge-vectors.json', import.meta.url);
const README = new URL('./vectors/bridge-vectors.md', import.meta.url);
const text = readFileSync(FILE, 'utf8');
const V = JSON.parse(text) as Vectors;
const T = V.transcript;
const STEPS = T.steps;
const PAGE: PageInfo = { origin: 'https://github.com', scheme: 'https', host: 'github.com', port: 443 };

function unhex(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(value.match(/../g) ?? [], (b) => parseInt(b, 16));
}

function step(name: string): Step {
  const found = STEPS.find((s) => s.name === name);
  if (found === undefined) {
    throw new Error(`no step ${name}`);
  }
  return found;
}

async function aesKey(raw: string): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', unhex(raw), 'AES-GCM', false, ['encrypt', 'decrypt']);
}

async function failure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (e) {
    return e instanceof BridgeFailure ? e.code : `not a BridgeFailure: ${String(e)}`;
  }
  return 'resolved';
}

/** The extension's next n_e: the transcript's, so that its hello and everything after it are exact. */
function nextNonce(): void {
  vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementationOnce((array) => {
    (array as unknown as Uint8Array).set(unhex(T.extensionNonce));
    return array;
  });
}

/**
 * A relay and app that answer from a script: `status` and `attach` like the relay, every other message must be the
 * next expected request, byte for byte, and gets the scripted answer.
 */
class Script {
  readonly mismatches: string[] = [];
  readonly ports: ScriptedPort[] = [];

  constructor(readonly exchanges: { request: string; answer: string }[]) {
  }

  readonly connect = (): NativePort => {
    const port = new ScriptedPort(this);
    this.ports.push(port);
    return port;
  };
}

class ScriptedPort implements NativePort {
  private messageListeners: ((m: unknown) => void)[] = [];
  private attached = false;
  closed = false;

  constructor(private readonly script: Script) {
  }

  send(message: Record<string, unknown>): void {
    const sent = JSON.stringify(message); // as native messaging serialises it
    queueMicrotask(() => {
      if (this.closed) {
        return;
      }
      if (!this.attached && message.type === 'status') {
        this.emit({ type: 'status', state: 'RUNNING', instances: [{ instance: T.instance, state: 'UNLOCKED' }] });
      } else if (!this.attached && message.type === 'attach') {
        this.attached = true;
        this.emit({ type: 'attached', instance: message.instance });
      } else {
        const next = this.script.exchanges.shift();
        if (next === undefined) {
          this.script.mismatches.push(`unexpected ${sent}`);
          return;
        }
        if (next.request !== sent) {
          this.script.mismatches.push(`expected ${next.request}, sent ${sent}`);
        }
        this.emit(JSON.parse(next.answer));
      }
    });
  }

  close(): void {
    this.closed = true;
  }

  onMessage(listener: (message: unknown) => void): void {
    this.messageListeners.push(listener);
  }

  onDisconnect(): void {
    // the script never ends a port by itself
  }

  private emit(message: unknown): void {
    for (const listener of this.messageListeners) {
      listener(message);
    }
  }
}

function exchanges(from: number, to: number): { request: string; answer: string }[] {
  return STEPS.slice(from, to + 1).map((s) => ({ request: s.request, answer: s.answer }));
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the vectors file', () => {
  it('is the copy whose SHA-256 the README names (the same file as the app\'s)', () => {
    const sha = createHash('sha256').update(text.replace(/\r\n/g, '\n'), 'utf8').digest('hex');
    expect(readFileSync(README, 'utf8')).toContain(`SHA-256: \`${sha}\``);
  });

  it('holds every section', () => {
    expect(V.keys).toHaveLength(3);
    expect(V.sealed.length).toBeGreaterThanOrEqual(6);
    expect(V.rejected.length).toBeGreaterThanOrEqual(8);
    expect(V.frames.length).toBeGreaterThanOrEqual(5);
    expect(V.malformedFrames.length).toBeGreaterThanOrEqual(6);
    expect(STEPS.map((s) => s.name)).toEqual(['pair.begin', 'pair.confirm', 'hello', 'candidates', 'secret',
      'secret (unknown ref)', 'unpair']);
    expect(V.sessionEnds.filter((v) => v.receiver === 'extension').length).toBeGreaterThanOrEqual(12);
  });
});

describe('session keys and the hello MAC', () => {
  it.each(V.keys.map((v) => [v.name, v] as const))('%s', async (_, v) => {
    const ne = unhex(v.extensionNonce);
    const na = unhex(v.appNonce);
    expect(hex(concat(ne, na))).toBe(v.salt);
    expect(hex(info('hatchlock/bridge/v1/hello', v.instance, v.caller))).toBe(v.helloInfo);
    expect(hex(info('hatchlock/bridge/v1/session', v.instance, v.caller))).toBe(v.sessionInfo);
    expect(hex(helloTranscript(v.instance, v.caller, v.pairingId, ne, na))).toBe(v.transcript);
    const kp = await importPairingKey(unhex(v.pairingKey));
    expect(hex(await hkdfBits(kp, ne, na, 'hello', v.instance, v.caller))).toBe(v.helloKey);
    expect(hex(await hkdfBits(kp, ne, na, 'session', v.instance, v.caller))).toBe(v.sessionKey);
    const keys = await deriveSessionKeys(kp, ne, na, v.instance, v.caller);
    const mac = new Uint8Array(await crypto.subtle.sign('HMAC', keys.hello,
      helloTranscript(v.instance, v.caller, v.pairingId, ne, na)));
    expect(hex(mac)).toBe(v.mac);
    expect(await verifyHello(keys.hello, v.instance, v.caller, v.pairingId, ne, na, unhex(v.mac))).toBe(true);
    // the non-extractable K_enc seals as the vector's raw key does
    const plaintext = new TextEncoder().encode('{"type":"ok"}');
    expect(hex(await seal(keys.session, TO_APP, 1, plaintext)))
      .toBe(hex(await seal(await aesKey(v.sessionKey), TO_APP, 1, plaintext)));
  });
});

describe('nonces', () => {
  it('puts the direction first and the sequence as 11 bytes big-endian', () => {
    for (const v of V.nonces) {
      expect(hex(nonce(v.direction, v.sequence))).toBe(v.nonce);
    }
  });

  it.each(V.invalidNonces.map((v) => [v.name, v] as const))('refuses %s', (_, v) => {
    expect(v.checkedBy).toContain('extension');
    expect(() => nonce(v.direction, v.sequence)).toThrow();
  });
});

describe('sealed messages', () => {
  it.each(V.sealed.map((v) => [v.name, v] as const))('%s', async (_, v) => {
    const key = await aesKey(v.key);
    const sealed = await seal(key, v.direction, v.sequence, unhex(v.plaintext));
    expect(hex(sealed)).toBe(v.sealed);
    expect(hex(await open(key, v.direction, v.sequence, unhex(v.sealed)))).toBe(v.plaintext);
    expect(JSON.stringify({ s: v.sequence, c: toBase64(sealed) })).toBe(v.envelope);
  });

  it.each(V.rejected.map((v) => [v.name, v] as const))('does not open: %s', async (_, v) => {
    await expect(open(await aesKey(v.key), v.direction, v.sequence, unhex(v.sealed))).rejects.toThrow();
  });
});

describe('secret frames', () => {
  it.each(V.frames.map((v) => [v.name, v] as const))('%s', (_, v) => {
    expect(hex(secretFrame(v.what, unhex(v.value)))).toBe(v.frame);
    const parsed = parseSecretFrame(unhex(v.frame));
    expect(parsed?.what).toBe(v.what);
    expect(hex(parsed!.value)).toBe(v.value);
  });

  it.each(V.malformedFrames.map((v) => [v.name, v] as const))('refuses %s', (_, v) => {
    expect(parseSecretFrame(unhex(v.frame))).toBeNull();
  });
});

describe('the pairing key of the paired answer', () => {
  it.each(V.pairingKeys.map((v) => [v.name, v] as const))('decodes %s', (_, v) => {
    expect(hex(fromBase64(v.key)!)).toBe(v.bytes);
  });

  it.each(V.invalidPairingKeys.map((v) => [v.name, v] as const))('refuses %s and stores nothing', async (_, v) => {
    const paired = JSON.parse(step('pair.confirm').answer) as Record<string, unknown>;
    const script = new Script([...exchanges(0, 0),
      { request: step('pair.confirm').request, answer: JSON.stringify({ ...paired, key: v.key }) }]);
    const store = memoryPairingStore();
    const bridge = new Bridge({ connect: script.connect, caller: T.caller, store, timeoutMs: 1000 });
    await bridge.pairBegin(await bridge.status(), 'Chrome', 'Chrome');
    expect(await failure(bridge.pairConfirm(JSON.parse(step('pair.confirm').request).code))).toBe('PROTOCOL');
    expect(store.current).toBeNull();
    expect(script.mismatches).toEqual([]);
  });
});

describe('the transcript', () => {
  it('replays from pair.begin to unpair, every message byte for byte', async () => {
    const script = new Script(exchanges(0, STEPS.length - 1));
    const store = memoryPairingStore();
    const bridge = new Bridge({ connect: script.connect, caller: T.caller, store, timeoutMs: 1000 });

    const pending = await bridge.pairBegin(await bridge.status(), 'Chrome', 'Chrome');
    expect(pending.attemptsLeft).toBe(3);
    nextNonce();
    await bridge.pairConfirm(JSON.parse(step('pair.confirm').request).code);
    expect(store.current?.pairingId).toBe(T.pairingId);
    expect(store.current?.key.extractable).toBe(false);
    const session = bridge.session(T.instance);
    expect(session).not.toBeNull();

    const view = await bridge.candidates(session!, PAGE);
    expect(view.candidates).toHaveLength(1);
    const ref = view.candidates[0]!.ref;
    const secret = await bridge.secret(session!, ref, PAGE, 'password');
    expect(hex(secret.secret.value)).toBe(hex(parseSecretFrame(unhex(step('secret').answerPlaintext!))!.value));
    expect(new TextDecoder().decode(secret.secret.value)).toBe('github-password');
    secret.wipe();
    expect(await failure(bridge.secret(session!, 'AAAAAAAAAAAAAAAAAAAAAA', PAGE, 'password'))).toBe('NOT_FOUND');
    const unpaired = await session!.request({ type: 'unpair' });
    expect(unpaired).toEqual({ kind: 'json', message: { type: 'ok' } });

    expect(script.mismatches).toEqual([]);
    expect(script.exchanges).toEqual([]);
  });
});

describe('messages that end the session', () => {
  const ends = V.sessionEnds.filter((v) => v.receiver === 'extension');

  it.each(ends.map((v) => [`${v.name} (after ${STEPS[v.afterStep]!.name})`, v] as const))('%s', async (_, v) => {
    const hello = STEPS.indexOf(step('hello'));
    const broken = STEPS[v.afterStep + 1]!;
    const script = new Script([...exchanges(hello, v.afterStep), { request: broken.request, answer: v.message }]);
    const port = new RelayPort(script.connect, 1000);
    const kp = await importPairingKey(unhex(T.pairingKey));
    nextNonce();
    if (broken.name === 'hello') {
      expect(await failure(Session.open(port, kp, T.pairingId, T.instance, T.caller))).toBe(v.expect);
    } else {
      const session = await Session.open(port, kp, T.pairingId, T.instance, T.caller);
      for (const s of STEPS.slice(hello + 1, v.afterStep + 1)) {
        const answer = await session.request(JSON.parse(s.requestPlaintext!));
        if (answer.kind === 'secret') {
          answer.wipe();
        }
      }
      expect(await failure(session.request(JSON.parse(broken.requestPlaintext!)))).toBe(v.expect);
      expect(session.alive).toBe(false);
    }
    expect(port.closed).toBe(true);
    expect(script.ports.every((p) => p.closed)).toBe(true);
    expect(script.mismatches).toEqual([]);
  });
});
