/**
 * The known-answer vectors of the bridge (test/vectors/bridge-vectors.json, format in bridge-vectors.md beside it),
 * written by the app's BridgeVectorsTest from the app's implementation; the app's repository holds the same file.
 * Every vector is checked against this implementation: the key derivation and hello MAC, the nonces, sealing and
 * opening, the secret frame, the pairing key of the `paired` answer, a whole exchange from `pair.begin` to `unpair`
 * byte for byte, the same with two instances over the relay's one native port, the relay's refusals, and every
 * message the extension must refuse.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Bridge } from '../src/bridge/bridge';
import {
  TO_APP, concat, deriveSessionKeys, fromBase64, hex, hkdfBits, importPairingKey, info, nonce, open, seal,
  toBase64, transcript as helloTranscript, verifyHello,
} from '../src/bridge/crypto';
import { parseSecretFrame, requestFrame, secretFrame } from '../src/bridge/frames';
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
interface RelayStep {
  name: string; instance: string | null; appRandom: string[]; send: string; receive: string; sequence?: number;
  requestPlaintext?: string; answerPlaintext?: string;
}
interface RelayVectors {
  proto: number; caller: string; pairingId: string; pairingKey: string;
  instances: { instance: string; extensionNonce: string; appNonce: string; sessionKey: string }[];
  steps: RelayStep[];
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
  relay: RelayVectors;
  relayRefusals: { name: string; send: string; receive: string }[];
  requestFrames: { name: string; head: string; value: string; frame: string }[];
  writes: {
    instance: string; caller: string; pairingId: string; pairingKey: string; extensionNonce: string;
    appNonce: string; sessionKey: string; steps: (Step & { appAction?: string; answerText?: string })[];
  };
  picks: {
    instance: string; caller: string; pairingId: string; pairingKey: string; extensionNonce: string;
    appNonce: string; sessionKey: string; steps: (Step & { appAction?: string; answerText?: string })[];
  };
  copies: {
    instance: string; caller: string; pairingId: string; pairingKey: string; extensionNonce: string;
    appNonce: string; sessionKey: string; steps: (Step & { appAction?: string; answerText?: string })[];
  };
  health: {
    instance: string; caller: string; pairingId: string; pairingKey: string; extensionNonce: string;
    appNonce: string; sessionKey: string; steps: (Step & { answerText?: string })[];
  };
  forms: {
    instance: string; caller: string; pairingId: string; pairingKey: string; extensionNonce: string;
    appNonce: string; sessionKey: string; steps: (Step & { appAction?: string; answerText?: string })[];
  };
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

/** The extension's next n_e (the transcript's by default), so that its hello and everything after it are exact. */
function nextNonce(value = T.extensionNonce): void {
  vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementationOnce((array) => {
    (array as unknown as Uint8Array).set(unhex(value));
    return array;
  });
}

/**
 * A relay and app that answer from a script: `status`, `attach` and `detach` like the relay (protocol 2), every
 * instance message must carry the next expected request, byte for byte, and gets the scripted answer in the
 * envelope of the transcript's instance.
 */
class Script {
  readonly mismatches: string[] = [];
  readonly ports: ScriptedPort[] = [];
  readonly detached: string[] = [];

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
  closed = false;

  constructor(private readonly script: Script) {
  }

  send(message: Record<string, unknown>): void {
    const sent = JSON.stringify(message); // as native messaging serialises it
    queueMicrotask(() => {
      if (this.closed) {
        return;
      }
      if (message.type === 'status' && message.proto === 2) {
        this.emit({ type: 'status', proto: 2, state: 'RUNNING', instances: [{ instance: T.instance, state: 'UNLOCKED' }] });
      } else if (message.type === 'attach' && message.proto === 2) {
        this.emit({ type: 'attached', proto: 2, instance: message.instance });
      } else if (message.type === 'detach' && message.proto === 2) {
        this.script.detached.push(String(message.instance));
        this.emit({ type: 'ok', proto: 2 });
      } else if (message.instance === T.instance && 'message' in message) {
        const next = this.script.exchanges.shift();
        const request = JSON.stringify(message.message);
        if (sent !== `{"instance":"${T.instance}","message":${request}}`) {
          this.script.mismatches.push(`not an envelope: ${sent}`);
        }
        if (next === undefined) {
          this.script.mismatches.push(`unexpected ${request}`);
          return;
        }
        if (next.request !== request) {
          this.script.mismatches.push(`expected ${next.request}, sent ${request}`);
        }
        this.emit({ instance: T.instance, message: JSON.parse(next.answer) });
      } else {
        this.script.mismatches.push(`unexpected ${sent}`);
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

  emit(message: unknown): void {
    for (const listener of this.messageListeners) {
      listener(message);
    }
  }
}

/**
 * The relay vector's native port: every message the extension sends must be the next step's `send`, byte for
 * byte, and gets that step's `receive`.
 */
class RelayScript implements NativePort {
  readonly mismatches: string[] = [];
  private messageListeners: ((m: unknown) => void)[] = [];
  closed = false;
  connects = 0;

  constructor(readonly steps: { send: string; receive: string; then?: string }[]) {
  }

  readonly connect = (): NativePort => {
    this.connects++;
    return this;
  };

  send(message: Record<string, unknown>): void {
    const sent = JSON.stringify(message);
    queueMicrotask(() => {
      const next = this.steps.shift();
      if (next === undefined) {
        this.mismatches.push(`unexpected ${sent}`);
        return;
      }
      if (next.send !== sent) {
        this.mismatches.push(`expected ${next.send}, sent ${sent}`);
      }
      for (const text of next.then === undefined ? [next.receive] : [next.receive, next.then]) {
        const answer = JSON.parse(text) as unknown;
        for (const listener of this.messageListeners) {
          listener(answer);
        }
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
    // never ends by itself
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
    expect(V.relay.proto).toBe(2);
    expect(V.relay.instances.map((i) => i.instance)).toHaveLength(2);
    expect(V.relay.steps.map((s) => s.name)).toEqual(['status', 'attach A', 'pair.begin (A)', 'pair.confirm (A)',
      'hello (A)', 'attach B', 'hello (B)', 'candidates (A)', 'candidates (B)', 'secret (B)', 'detach B', 'secret (A)']);
    expect(V.relayRefusals.length).toBeGreaterThanOrEqual(11);
    expect(V.copies.steps.map((s) => s.name)).toEqual(['pair.begin', 'pair.confirm', 'hello',
      'candidates (github.com)', 'copy (username)', 'copy (password)', 'copy (a code of a login without one)',
      'copy (unknown what)', 'candidates (accounts.shop.example)', 'copy (one-time code)',
      'copyTotp (the earlier form)', 'candidates (bank.example)', 'copy (username of a protected login)',
      'copy (password of a protected login)']);
    expect(V.health.steps.map((s) => s.name)).toEqual(['pair.begin', 'pair.confirm', 'hello',
      'candidates (forum.example)', 'health.show', 'health.show (a field beyond the ref and origin)',
      'health.show (a ref the app never gave)']);
    expect(V.forms.steps.map((s) => s.name)).toEqual(['pair.begin', 'pair.confirm', 'hello', 'items (shop.example)',
      'values (card, before the click in the app)', 'values (card: number, expiry, security code)',
      'values (identity, before the pairing may fill identities)', 'values (identity: name and postal code)',
      'values (a PIN is never a part)', 'values (a protected card)', 'items (a card for an http page)']);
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
    const relay = new RelayPort(script.connect, 1000);
    const port = await relay.attach(T.instance);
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
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(script.detached).toEqual([T.instance]); // the relay drops that instance's connection, the port stays
    expect(relay.closed).toBe(false);
    expect(script.mismatches).toEqual([]);
  });
});

describe('two instances over the relay\'s one port', () => {
  const R = V.relay;
  const [IA, IB] = R.instances;
  const PAGE_R = PAGE;

  it('replays pairing, two sessions, lookups, secrets and a detach, every message byte for byte', async () => {
    const relay = new RelayScript(R.steps.map((s) => ({ send: s.send, receive: s.receive })));
    const store = memoryPairingStore();
    const bridge = new Bridge({ connect: relay.connect, caller: R.caller, store, timeoutMs: 1000 });
    const status = await bridge.status();
    expect(status).toEqual({ state: 'RUNNING', instances: [{ instance: IA!.instance, state: 'UNLOCKED' },
      { instance: IB!.instance, state: 'UNLOCKED' }] });
    await bridge.pairBegin(status, 'Chrome', 'Chrome');
    nextNonce(IA!.extensionNonce);
    const confirm = JSON.parse(R.steps.find((s) => s.name === 'pair.confirm (A)')!.send) as { message: { code: string } };
    await bridge.pairConfirm(confirm.message.code);
    expect(store.current?.pairingId).toBe(R.pairingId);
    nextNonce(IB!.extensionNonce);
    const connections = await bridge.connectAll(status);
    expect(connections.map((c) => c.failure)).toEqual([null, null]);
    const a = bridge.session(IA!.instance)!;
    const b = bridge.session(IB!.instance)!;
    const refA = (await bridge.candidates(a, PAGE_R)).candidates[0]!.ref;
    const refB = (await bridge.candidates(b, PAGE_R)).candidates[0]!.ref;
    const secretB = await bridge.secret(b, refB, PAGE_R, 'password');
    expect(new TextDecoder().decode(secretB.secret.value)).toBe('github-password');
    secretB.wipe();
    b.end(); // the session with B ends: its instance is detached, A's session goes on
    await new Promise((resolve) => setTimeout(resolve, 0));
    const secretA = await bridge.secret(a, refA, PAGE_R, 'password');
    expect(new TextDecoder().decode(secretA.secret.value)).toBe('github-password');
    secretA.wipe();
    expect(relay.mismatches).toEqual([]);
    expect(relay.steps).toEqual([]);
    expect(relay.connects).toBe(1);
  });

  it('opens each sealed answer under its own instance\'s key only', async () => {
    for (const s of R.steps.filter((x) => x.sequence !== undefined)) {
      const answer = JSON.parse(s.receive) as { instance: string; message: { c: string } };
      expect(answer.instance).toBe(s.instance);
      for (const i of R.instances) {
        const opened = open(await aesKey(i.sessionKey), 2, s.sequence!, fromBase64(answer.message.c)!);
        if (i.instance === s.instance) {
          expect(hex(await opened)).toBe(s.answerPlaintext);
        } else {
          await expect(opened).rejects.toThrow();
        }
      }
    }
  });

  it('fails an answer of one instance taken in under another', async () => {
    // B's first sealed answer, delivered under A's name in place of A's: it does not open under A's key
    const steps = R.steps.map((s) => ({ send: s.send, receive: s.receive }));
    const at = R.steps.findIndex((s) => s.name === 'candidates (A)');
    const forB = JSON.parse(R.steps.find((s) => s.name === 'candidates (B)')!.receive) as { message: unknown };
    steps[at] = { send: steps[at]!.send, receive: JSON.stringify({ instance: IA!.instance, message: forB.message }) };
    const relay = new RelayScript([...steps.slice(0, at + 1),
      { send: `{"type":"detach","proto":2,"instance":"${IA!.instance}"}`, receive: '{"type":"ok","proto":2}' }]);
    const store = memoryPairingStore();
    const bridge = new Bridge({ connect: relay.connect, caller: R.caller, store, timeoutMs: 1000 });
    const status = await bridge.status();
    await bridge.pairBegin(status, 'Chrome', 'Chrome');
    nextNonce(IA!.extensionNonce);
    const confirm = JSON.parse(R.steps.find((s) => s.name === 'pair.confirm (A)')!.send) as { message: { code: string } };
    await bridge.pairConfirm(confirm.message.code);
    nextNonce(IB!.extensionNonce);
    await bridge.connectAll(status);
    expect(await failure(bridge.candidates(bridge.session(IA!.instance)!, PAGE_R))).toBe('SESSION_ENDED');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(relay.mismatches).toEqual([]);
    expect(relay.steps).toEqual([]); // A was detached, nothing else was sent
    expect(bridge.session(IB!.instance)?.alive).toBe(true);
  });

  it.each(V.relayRefusals.map((v) => [v.name, v] as const))('the relay refuses %s', (_, v) => {
    const answer = JSON.parse(v.receive) as Record<string, unknown>;
    if ('message' in answer) {
      // in an envelope, without proto: of an instance this port has no channel for, or of none at all; the
      // extension drops it, so it is never taken for the answer to a request of the relay's own
      expect(Object.keys(answer)).toEqual(['instance', 'message']);
      expect(['NOT_ATTACHED', 'BAD_REQUEST']).toContain((answer.message as { error: string }).error);
    } else {
      expect(answer.proto).toBe(2);
      expect(['error', 'ok']).toContain(answer.type);
    }
  });

  it('drops an envelope answer of no instance and keeps its own answers in order', async () => {
    const refusal = V.relayRefusals.find((v) => v.name === 'an envelope without a valid address')!;
    const running = '{"type":"status","proto":2,"state":"RUNNING","instances":[]}';
    // the envelope comes first; the status answer after it is the one taken
    const relay = new RelayScript([{ send: '{"type":"status","proto":2}', receive: refusal.receive, then: running }]);
    const bridge = new Bridge({ connect: relay.connect, caller: R.caller, store: memoryPairingStore(), timeoutMs: 1000 });
    expect(await bridge.status()).toEqual({ state: 'RUNNING', instances: [] });
    expect(relay.mismatches).toEqual([]);
  });

  it('turns the relay\'s PROTO_MISMATCH into a clear failure', async () => {
    const refusal = V.relayRefusals.find((v) => v.name === 'no proto (the first protocol)')!;
    const relay = new RelayScript([{ send: '{"type":"status","proto":2}', receive: refusal.receive }]);
    const bridge = new Bridge({ connect: relay.connect, caller: R.caller, store: memoryPairingStore(), timeoutMs: 1000 });
    expect(await failure(bridge.status())).toBe('PROTO_MISMATCH');
  });
});

describe('saving and generating', () => {
  const W = V.writes;

  it('builds the request frame of save byte for byte', () => {
    expect(V.requestFrames.length).toBeGreaterThanOrEqual(2);
    for (const v of V.requestFrames) {
      expect(hex(requestFrame(new TextEncoder().encode(v.head), unhex(v.value))), v.name).toBe(v.frame);
    }
  });

  it('replays the writes exchange, every message byte for byte, and wipes the password it sends', async () => {
    expect(W.instance).toBe(T.instance);
    const script = new Script(W.steps.map((s) => ({ request: s.request, answer: s.answer })));
    const store = memoryPairingStore();
    const bridge = new Bridge({ connect: script.connect, caller: W.caller, store, timeoutMs: 1000 });
    await bridge.pairBegin(await bridge.status(), 'Chrome', 'Chrome');
    nextNonce(W.extensionNonce);
    await bridge.pairConfirm(JSON.parse(W.steps[1]!.request).code);
    const session = bridge.session(W.instance)!;
    const page = (host: string): PageInfo => ({ origin: `https://${host}`, scheme: 'https', host, port: 443 });
    const NEW = page('new.example');
    const bytes = (value: string) => new TextEncoder().encode(value);

    const first = bytes('secret-1');
    expect(await failure(bridge.save(session, NEW, 'ann', first))).toBe('NO_WRITE');
    expect(first.every((b) => b === 0)).toBe(true);
    const created = await bridge.save(session, NEW, 'ann', bytes('secret-1'));
    expect(created).toMatchObject({ kind: 'save', action: 'create', title: 'new.example', username: 'ann',
      host: 'new.example', lookalike: null });
    expect(await bridge.confirmSave(session, NEW, created.token)).toBe('created');
    const update = await bridge.save(session, PAGE, 'octo', bytes('new-github-password'));
    expect(update).toMatchObject({ action: 'update', title: 'GitHub' });
    expect(await bridge.confirmSave(session, PAGE, update.token)).toBe('updated');
    const SHOP = page('accounts.shop.example');
    const same = await bridge.save(session, SHOP, 'joe', bytes('shop-password'));
    expect(same).toMatchObject({ action: 'update', title: 'Shop' });
    expect(await bridge.confirmSave(session, SHOP, same.token)).toBe('updated'); // the same password: no oracle
    const SIGNUP = page('signup.example');
    const generate = await bridge.generate(session, SIGNUP, 'ann', { mode: 'characters', length: 20, classes: 'ld' });
    expect(generate).toMatchObject({ kind: 'generate', action: 'create', title: 'signup.example' });
    await bridge.cancelWrite(session, generate.token);
    expect(await failure(bridge.confirmGenerate(session, SIGNUP, generate.token))).toBe('NOT_FOUND');
    expect(await failure(bridge.save(session, NEW, '{REF:P@I:0}', bytes('x')))).toBe('INVALID_VALUE');
    let lookalike: unknown;
    try {
      await bridge.save(session, page('github.com.evil.example'), 'octo', bytes('x'));
    } catch (e) {
      lookalike = e;
    }
    expect(lookalike).toBeInstanceOf(BridgeFailure);
    expect((lookalike as BridgeFailure).code).toBe('LOOKALIKE');
    expect((lookalike as BridgeFailure).site).toBe('github.com');
    expect(session.alive).toBe(true);
    expect(script.mismatches).toEqual([]);
    expect(script.exchanges).toEqual([]);
  });
});

describe('Search in Hatchlock (picks)', () => {
  const P = V.picks;

  it('replays the picks exchange byte for byte: only the origin goes, one chosen login comes back, once', async () => {
    expect(P.steps.map((s) => s.name)).toEqual(['pair.begin', 'pair.confirm', 'hello', 'candidates (none)', 'pick',
      'candidates (picked)', 'secret (picked)', 'secret (picked, a second time)', 'pick (within 10 seconds)',
      'pick (a field beyond the origin)', 'pick (lookalike)']);
    expect(P.steps.find((s) => s.name === 'candidates (picked)')?.appAction).toBe('choose');
    const script = new Script(P.steps.map((s) => ({ request: s.request, answer: s.answer })));
    const bridge = new Bridge({ connect: script.connect, caller: P.caller, store: memoryPairingStore(), timeoutMs: 1000 });
    await bridge.pairBegin(await bridge.status(), 'Chrome', 'Chrome');
    nextNonce(P.extensionNonce);
    await bridge.pairConfirm(JSON.parse(P.steps[1]!.request).code);
    const session = bridge.session(P.instance)!;
    const page = (host: string): PageInfo => ({ origin: `https://${host}`, scheme: 'https', host, port: 443 });
    const NEW = page('new.example');

    expect((await bridge.candidates(session, NEW)).candidates).toEqual([]);
    await bridge.pick(session, NEW);
    const listed = await bridge.candidates(session, NEW);
    expect(listed.candidates).toHaveLength(1);
    expect(listed.candidates[0]).toMatchObject({ title: 'GitHub', username: 'octo', match: 'picked',
      matchedHost: 'new.example' });
    const ref = listed.candidates[0]!.ref;
    const secret = await bridge.secret(session, ref, NEW, 'password');
    expect(new TextDecoder().decode(secret.secret.value)).toBe('github-password');
    secret.wipe();
    expect(await failure(bridge.secret(session, ref, NEW, 'password'))).toBe('NOT_FOUND');
    expect(await failure(bridge.pick(session, page('other.example')))).toBe('RATE_LIMITED');
    // the extension never sends more than the origin; the app refuses it all the same
    const extra = await session.request({ type: 'pick', scheme: 'https', host: 'new.example', port: 443,
      query: 'bank' });
    expect(extra.kind === 'json' && extra.message.error).toBe('BAD_REQUEST');
    let lookalike: unknown;
    try {
      await bridge.pick(session, page('github.com.evil.example'));
    } catch (e) {
      lookalike = e;
    }
    expect((lookalike as BridgeFailure).code).toBe('LOOKALIKE');
    expect((lookalike as BridgeFailure).site).toBeUndefined(); // a bare refusal
    expect(session.alive).toBe(true);
    expect(script.mismatches).toEqual([]);
    expect(script.exchanges).toEqual([]);
  });
});

describe('copies by the app', () => {
  const C = V.copies;

  it('replays the copies exchange, every message byte for byte, and no answer holds a value', async () => {
    expect(C.instance).toBe(T.instance);
    const script = new Script(C.steps.map((s) => ({ request: s.request, answer: s.answer })));
    const bridge = new Bridge({ connect: script.connect, caller: C.caller, store: memoryPairingStore(), timeoutMs: 1000 });
    await bridge.pairBegin(await bridge.status(), 'Chrome', 'Chrome');
    nextNonce(C.extensionNonce);
    await bridge.pairConfirm(JSON.parse(C.steps[1]!.request).code);
    const session = bridge.session(C.instance)!;
    const page = (host: string): PageInfo => ({ origin: `https://${host}`, scheme: 'https', host, port: 443 });
    const GITHUB = page('github.com');
    let ref = (await bridge.candidates(session, GITHUB)).candidates[0]!.ref;
    expect(await bridge.copy(session, ref, GITHUB, 'username')).toEqual({ what: 'username' });
    expect(await bridge.copy(session, ref, GITHUB, 'password')).toEqual({ what: 'password' });
    expect(await failure(bridge.copy(session, ref, GITHUB, 'totp'))).toBe('NO_TOTP');
    // the extension never sends these two (its `copy` takes only username, password and totp, and it no longer
    // sends `copyTotp`); sent raw here so that the sequence numbers of the exchange stay the app's
    const raw = async (request: Record<string, unknown>): Promise<unknown> => {
      const answer = await session.request(request);
      return answer.kind === 'json' ? answer.message : 'frame';
    };
    expect(await raw({ type: 'copy', ref, scheme: 'https', host: 'github.com', port: 443, what: 'notes' }))
      .toEqual({ type: 'error', error: 'BAD_REQUEST' });
    const SHOP = page('accounts.shop.example');
    ref = (await bridge.candidates(session, SHOP)).candidates[0]!.ref;
    const code = await bridge.copy(session, ref, SHOP, 'totp');
    expect(code).toEqual({ what: 'totp', period: 30, remaining: expect.any(Number) });
    expect(code.remaining).toBeGreaterThanOrEqual(1);
    expect(code.remaining).toBeLessThanOrEqual(30);
    expect(await raw({ type: 'copyTotp', ref, scheme: 'https', host: 'accounts.shop.example', port: 443 }))
      .toEqual({ type: 'ok' });
    const BANK = page('bank.example');
    ref = (await bridge.candidates(session, BANK)).candidates[0]!.ref;
    expect(await bridge.copy(session, ref, BANK, 'username')).toEqual({ what: 'username' });
    expect(await failure(bridge.copy(session, ref, BANK, 'password'))).toBe('REPROMPT');
    expect(session.alive).toBe(true);
    expect(script.mismatches).toEqual([]);
    expect(script.exchanges).toEqual([]);
    for (const s of C.steps.filter((x) => x.name.startsWith('copy'))) {
      const answer = s.answerText ?? '';
      expect(answer, s.name).not.toMatch(/github-password|bank-password|"octo"|"jane"|\d{6}/);
    }
  });
});

describe('the password check beside a candidate', () => {
  const H = V.health;

  it('replays the health exchange: flags only, none for a protected login, and health.show answered ok', async () => {
    expect(H.instance).toBe(T.instance);
    const script = new Script(H.steps.map((s) => ({ request: s.request, answer: s.answer })));
    const bridge = new Bridge({ connect: script.connect, caller: H.caller, store: memoryPairingStore(), timeoutMs: 1000 });
    await bridge.pairBegin(await bridge.status(), 'Chrome', 'Chrome');
    nextNonce(H.extensionNonce);
    await bridge.pairConfirm(JSON.parse(H.steps[1]!.request).code);
    const session = bridge.session(H.instance)!;
    const FORUM: PageInfo = { origin: 'https://forum.example', scheme: 'https', host: 'forum.example', port: 443 };

    const view = await bridge.candidates(session, FORUM);
    expect(view.candidates.map((c) => [c.title, c.reprompt, c.health])).toEqual([
      ['Forum', false, ['weak', 'reused']],
      ['Forum (old account)', false, ['weak', 'reused']],
      ['Forum admin', true, []],
    ]);
    const ref = view.candidates.find((c) => c.title === 'Forum')!.ref;
    await bridge.showHealth(session, ref, FORUM);
    // the extension never sends more than the ref and the origin; the app refuses it all the same
    const extra = await session.request({ type: 'health.show', ref, scheme: 'https', host: 'forum.example', port: 443,
      entry: 'Forum' });
    expect(extra.kind === 'json' && extra.message.error).toBe('BAD_REQUEST');
    expect(await failure(bridge.showHealth(session, 'AAAAAAAAAAAAAAAAAAAAAA', FORUM))).toBe('NOT_FOUND');
    expect(session.alive).toBe(true);
    expect(script.mismatches).toEqual([]);
    expect(script.exchanges).toEqual([]);
    for (const s of H.steps.filter((x) => x.sequence !== undefined)) {
      expect(s.answerText ?? '', s.name).not.toMatch(/Summer2024!|password1|"bits"|"score"|"count"/);
    }
  });
});

describe('cards and identities', () => {
  const F = V.forms;

  it('replays the forms exchange: display data in the list, exactly the parts asked for in each frame', async () => {
    expect(F.instance).toBe(T.instance);
    const script = new Script(F.steps.map((s) => ({ request: s.request, answer: s.answer })));
    const bridge = new Bridge({ connect: script.connect, caller: F.caller, store: memoryPairingStore(), timeoutMs: 1000 });
    await bridge.pairBegin(await bridge.status(), 'Chrome', 'Chrome');
    nextNonce(F.extensionNonce);
    await bridge.pairConfirm(JSON.parse(F.steps[1]!.request).code);
    const session = bridge.session(F.instance)!;
    const SHOP: PageInfo = { origin: 'https://shop.example', scheme: 'https', host: 'shop.example', port: 443 };

    const items = await bridge.items(session, SHOP, ['card', 'identity']);
    expect(items.cards.map((c) => [c.title, c.brand, c.last4, c.reprompt])).toEqual([
      ['Corporate', 'Mastercard', '2222', true], ['Visa private', 'Visa', '1111', false]]);
    expect(items.identities.map((i) => [i.title, i.reprompt])).toEqual([['Home', false]]);
    const cardParts = ['cc-number', 'cc-exp-month', 'cc-exp-year', 'cc-csc'];
    // every card waits for the user's click in the app (the step after it comes once the user allowed it)
    expect(await failure(bridge.values(session, items.cards[1]!.ref, SHOP, 'card', cardParts))).toBe('CONFIRM_IN_APP');
    const card = await bridge.values(session, items.cards[1]!.ref, SHOP, 'card', cardParts);
    expect(Object.fromEntries(card)).toEqual({ 'cc-number': '4111111111111111', 'cc-exp-month': '03',
      'cc-exp-year': '2029', 'cc-csc': '123' });
    const personParts = ['given-name', 'family-name', 'postal-code', 'address-level2'];
    expect(await failure(bridge.values(session, items.identities[0]!.ref, SHOP, 'identity', personParts)))
      .toBe('NO_IDENTITIES');
    const person = await bridge.values(session, items.identities[0]!.ref, SHOP, 'identity', personParts);
    expect(Object.fromEntries(person)).toEqual({ 'given-name': 'Ann', 'family-name': 'Example', 'postal-code': '8001',
      'address-level2': 'Zürich' });
    // the extension never asks for a PIN (no field maps to one); sent raw so that the sequence numbers stay the app's
    const pin = await session.request({ type: 'values', ref: items.cards[1]!.ref, scheme: 'https',
      host: 'shop.example', port: 443, parts: ['cc-pin'] });
    expect(pin.kind === 'json' && pin.message.error).toBe('BAD_REQUEST');
    expect(await failure(bridge.values(session, items.cards[0]!.ref, SHOP, 'card', ['cc-number']))).toBe('REPROMPT');
    expect(await failure(bridge.items(session, { origin: 'http://shop.example', scheme: 'http', host: 'shop.example',
      port: 80 }, ['card']))).toBe('NOT_SECURE');
    expect(session.alive).toBe(true);
    expect(script.mismatches).toEqual([]);
    expect(script.exchanges).toEqual([]);
    expect(F.steps[3]!.answerText ?? '').not.toMatch(/4111111111111111|"123"|9876|Ann|Hauptstrasse|X1234567|2029/);
  });
});
