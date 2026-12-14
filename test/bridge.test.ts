import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Bridge, parseCandidates, parseHealth, type Connection } from '../src/bridge/bridge';
import { importPairingKey } from '../src/bridge/crypto';
import { parseSecretFrame, secretFrame } from '../src/bridge/frames';
import { memoryPairingStore } from '../src/bridge/pairing-store';
import { BridgeFailure, MAX_LATE, failureOfDisconnect } from '../src/bridge/relay';
import type { Session } from '../src/bridge/session';
import type { PageInfo } from '../src/shared/messages';
import { FakeHatchlock, frame } from './fake-hatchlock';

const A = '0123456789abcdef';
const B = 'fedcba9876543210';
const PAGE: PageInfo = { origin: 'https://example.com', scheme: 'https', host: 'example.com', port: 443 };
const decoder = new TextDecoder();

let app: FakeHatchlock;
let store: ReturnType<typeof memoryPairingStore>;
let bridge: Bridge;

async function paired(): Promise<void> {
  const { pairingId, key } = app.pair();
  store.current = { pairingId, key: await importPairingKey(new Uint8Array(key)) };
}

async function code(error: Promise<unknown>): Promise<string> {
  try {
    await error;
  } catch (e) {
    return e instanceof BridgeFailure ? e.code : 'not a BridgeFailure';
  }
  return 'resolved';
}

/** Lets the fake relay handle what was sent (each message is one microtask away). */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
  }
}

async function connect(): Promise<Connection[]> {
  return bridge.connectAll(await bridge.status());
}

beforeEach(() => {
  app = new FakeHatchlock();
  store = memoryPairingStore();
  bridge = new Bridge({ connect: app.connect, caller: app.caller, store, timeoutMs: 200 });
});

describe('status and start', () => {
  it('reports NOT_RUNNING and starts the app through the relay', async () => {
    expect(await bridge.status()).toEqual({ state: 'NOT_RUNNING' });
    await bridge.start();
    expect(app.starts).toBe(1);
  });

  it('passes the relay\'s start errors on', async () => {
    app.startError = 'START_FAILED';
    expect(await code(bridge.start())).toBe('START_FAILED');
    app.startError = 'RATE_LIMITED';
    expect(await code(bridge.start())).toBe('RATE_LIMITED');
  });

  it('tells a missing host registration from a relay that exits', async () => {
    app.connectError = 'Specified native messaging host not found.';
    expect(await code(bridge.status())).toBe('NO_HOST');
    bridge.closeAll();
    app.connectError = 'Native host has exited.';
    expect(await code(bridge.status())).toBe('HOST_EXITED');
  });

  it('takes every other reason of the browser for a relay that exited (no exit code reaches the extension)', () => {
    // Chrome: the relay exited (e.g. exit code 4, Java option variables weaken its JVM) or wrote no valid frame;
    // Firefox: a generic error or none at all
    for (const reason of ['Native host has exited.', 'Error when communicating with the native messaging host.',
      'An unexpected error occurred', null]) {
      expect(failureOfDisconnect(reason), String(reason)).toBe('HOST_EXITED');
    }
    for (const reason of ['Specified native messaging host not found.', 'No such native application hatchlock',
      'Access to the specified native messaging host is forbidden.']) {
      expect(failureOfDisconnect(reason), reason).toBe('NO_HOST');
    }
  });

  it('lists every live instance with its state', async () => {
    app.addInstance(A, 'UNLOCKED');
    app.addInstance(B, 'LOCKED');
    expect(await bridge.status()).toEqual({ state: 'RUNNING', instances: [
      { instance: A, state: 'UNLOCKED' }, { instance: B, state: 'LOCKED' }] });
  });

  it('refuses a malformed status answer', async () => {
    app.addInstance('not-a-handle', 'UNLOCKED');
    expect(await code(bridge.status())).toBe('PROTOCOL');
  });

  it('opens the UI of a locked instance through a channel of its own, detached afterwards', async () => {
    app.addInstance(A, 'LOCKED');
    expect(await bridge.openApp()).toBe('opened');
    expect(app.opened).toBe(1);
    await settle();
    expect(app.detaches).toEqual([A]);
    expect(app.ports).toHaveLength(1);
  });

  it('times out when the relay does not answer', async () => {
    app.silent = true;
    expect(await code(bridge.status())).toBe('TIMEOUT');
  });
});

describe('pairing', () => {
  beforeEach(() => {
    app.addInstance(A, 'UNLOCKED', [{ title: 'Example', username: 'ann', password: 'pw', host: 'example.com',
      matchedHost: 'example.com', match: 'exact' }]);
  });

  it('pairs with the code from the app, stores a non-extractable key and opens a session', async () => {
    const pending = await bridge.pairBegin(await bridge.status(), 'Chrome', 'Chrome');
    expect(pending.attemptsLeft).toBe(3);
    expect(app.lastPairBegin).toEqual({ type: 'pair.begin', browser: 'Chrome', label: 'Chrome' });
    expect(bridge.pendingPairing).not.toBeNull();
    await bridge.pairConfirm('482913');
    expect(store.current?.key.extractable).toBe(false);
    expect(store.current?.pairingId).toMatch(/^[0-9a-f]{32}$/);
    expect(bridge.pendingPairing).toBeNull();
    expect(bridge.session(A)?.alive).toBe(true);
    const vault = await bridge.candidates(bridge.session(A)!, PAGE);
    expect(vault.candidates.map((c) => c.title)).toEqual(['Example']);
  });

  it('counts wrong codes down and ends the pairing at the third', async () => {
    await bridge.pairBegin(await bridge.status(), 'Chrome', 'Chrome');
    const first = bridge.pairConfirm('000000').catch((e: unknown) => e);
    expect(await first).toMatchObject({ code: 'WRONG_CODE', attemptsLeft: 2 });
    expect(bridge.pendingPairing?.attemptsLeft).toBe(2);
    expect(await code(bridge.pairConfirm('000001'))).toBe('WRONG_CODE');
    expect(await code(bridge.pairConfirm('000002'))).toBe('PAIRING_FAILED');
    expect(bridge.pendingPairing).toBeNull();
    expect(store.current).toBeNull();
  });

  it('needs an unlocked instance and reports a busy pairing', async () => {
    app.lock(A);
    expect(await code(bridge.pairBegin(await bridge.status(), 'Chrome', 'Chrome'))).toBe('LOCKED');
    app.instances.get(A)!.state = 'UNLOCKED';
    app.pairingBusy = true;
    expect(await code(bridge.pairBegin(await bridge.status(), 'Chrome', 'Chrome'))).toBe('PAIRING_BUSY');
  });

  it('confirms only on the connection that began the pairing', async () => {
    expect(await code(bridge.pairConfirm('482913'))).toBe('NO_PENDING_PAIRING');
  });
});

describe('sessions', () => {
  beforeEach(async () => {
    app.addInstance(A, 'UNLOCKED', [
      { title: 'Example', username: 'ann', password: 'pässword', host: 'example.com', matchedHost: 'example.com',
        match: 'exact', totp: '123456' },
      { title: 'Accounts', username: 'bob', password: 'pw2', host: 'example.com', matchedHost: 'accounts.example.com',
        match: 'site', reprompt: true },
    ]);
    await paired();
  });

  it('says hello, checks the MAC, and exchanges sealed requests and answers', async () => {
    const [connection] = await connect();
    expect(connection?.failure).toBeNull();
    const session = connection!.session!;
    const vault = await bridge.candidates(session, PAGE);
    expect(vault).toMatchObject({ instance: A, vault: 'Personal', truncated: false });
    expect(vault.candidates).toEqual([
      expect.objectContaining({ title: 'Example', username: 'ann', match: 'exact', hasTotp: true, reprompt: false }),
      expect.objectContaining({ title: 'Accounts', matchedHost: 'accounts.example.com', match: 'site', reprompt: true }),
    ]);
    const ref = vault.candidates[0]!.ref;
    const secret = await bridge.secret(session, ref, PAGE, 'password');
    expect(secret.secret.what).toBe('password');
    expect(decoder.decode(secret.secret.value)).toBe('pässword');
    const view = secret.secret.value;
    secret.wipe();
    expect([...view].every((b) => b === 0)).toBe(true);
    expect(await bridge.copy(session, ref, PAGE, 'totp')).toEqual({ what: 'totp', period: 30, remaining: 17 });
    expect(await bridge.copy(session, ref, PAGE, 'password')).toEqual({ what: 'password' });
    expect(await bridge.copy(session, ref, PAGE, 'username')).toEqual({ what: 'username' });
    expect(app.copied).toEqual(['123456', 'pässword', 'ann']);
    expect(app.requests.find((r) => r.type === 'copy')).toEqual({ type: 'copy', ref, scheme: 'https',
      host: 'example.com', port: 443, what: 'totp' });
    // what went over the wire: only scheme, host and port of the page, never a URL or a path
    expect(app.requests[0]).toEqual({ type: 'candidates', scheme: 'https', host: 'example.com', port: 443 });
    // the relay saw nothing in clear after hello
    const wire = app.ports.flatMap((p) => p.sent).map((m) => m.message).filter((m): m is Record<string, unknown> =>
      typeof m === 'object' && m !== null && 's' in m);
    expect(wire.length).toBeGreaterThan(0);
    expect(JSON.stringify(wire)).not.toContain('example.com');
  });

  it('keeps one session and reuses it', async () => {
    await connect();
    await connect();
    expect(app.sessionsOpened).toBe(1);
  });

  it('passes sealed errors on and keeps the session', async () => {
    const session = (await connect())[0]!.session!;
    app.instances.get(A)!.secretError = 'CONFIRM_IN_APP';
    const ref = (await bridge.candidates(session, PAGE)).candidates[0]!.ref;
    expect(await code(bridge.secret(session, ref, PAGE, 'password'))).toBe('CONFIRM_IN_APP');
    app.instances.get(A)!.secretError = 'REPROMPT';
    expect(await code(bridge.secret(session, ref, PAGE, 'password'))).toBe('REPROMPT');
    expect(await code(bridge.secret(session, 'unknownref', PAGE, 'password'))).toBe('NOT_FOUND');
    expect(session.alive).toBe(true);
    // the username is free and still answered
    const user = await bridge.secret(session, ref, PAGE, 'username');
    expect(decoder.decode(user.secret.value)).toBe('ann');
    user.wipe();
  });

  it('ends the session on a replayed answer', async () => {
    const session = (await connect())[0]!.session!;
    await bridge.candidates(session, PAGE);
    app.replayNext = true;
    expect(await code(bridge.candidates(session, PAGE))).toBe('SESSION_ENDED');
    expect(session.alive).toBe(false);
  });

  it('ends the session on a skipped sequence number', async () => {
    const session = (await connect())[0]!.session!;
    app.skipNext = true;
    expect(await code(bridge.candidates(session, PAGE))).toBe('SESSION_ENDED');
    expect(session.alive).toBe(false);
  });

  it('ends the session on an altered answer or one under another key', async () => {
    let session = (await connect())[0]!.session!;
    app.tamperNext = true;
    expect(await code(bridge.candidates(session, PAGE))).toBe('SESSION_ENDED');
    expect(session.alive).toBe(false);
    session = (await connect())[0]!.session!;
    app.wrongKeyNext = true;
    expect(await code(bridge.candidates(session, PAGE))).toBe('SESSION_ENDED');
    expect(session.alive).toBe(false);
    // the next view opens a new session
    expect((await connect())[0]?.session?.alive).toBe(true);
  });

  it('refuses a secret answer for another field', async () => {
    const session = (await connect())[0]!.session!;
    const ref = (await bridge.candidates(session, PAGE)).candidates[0]!.ref;
    app.wrongWhat = true;
    expect(await code(bridge.secret(session, ref, PAGE, 'password'))).toBe('PROTOCOL');
    expect(session.alive).toBe(false);
  });

  describe('a sealed answer of the wrong kind ends the session (L2)', () => {
    const cases: [string, Buffer, (session: Session, ref: string) => Promise<unknown>][] = [
      ['a JSON answer to secret that is no error', Buffer.from('{"type":"ok"}'),
        (session, ref) => bridge.secret(session, ref, PAGE, 'password')],
      ['malformed candidates', Buffer.from('{"type":"candidates","vault":"V","candidates":[{"ref":1}]}'),
        (session) => bridge.candidates(session, PAGE)],
      ['candidates without a list', Buffer.from('{"type":"candidates","vault":"V"}'),
        (session) => bridge.candidates(session, PAGE)],
      ['a copy answer of another kind', Buffer.from('{"type":"ok"}'),
        (session, ref) => bridge.copy(session, ref, PAGE, 'totp')],
      ['a copy answer that names another value', Buffer.from('{"type":"copied","what":"username"}'),
        (session, ref) => bridge.copy(session, ref, PAGE, 'password')],
      ['a copy answer that carries a value', Buffer.from('{"type":"copied","what":"password","value":"pw"}'),
        (session, ref) => bridge.copy(session, ref, PAGE, 'password')],
      ['a code copy answer that carries the code', Buffer.from(
        '{"type":"copied","what":"totp","period":30,"remaining":17,"code":"123456"}'),
      (session, ref) => bridge.copy(session, ref, PAGE, 'totp')],
      ['a code copy answer with more seconds left than its period', Buffer.from(
        '{"type":"copied","what":"totp","period":30,"remaining":31}'),
      (session, ref) => bridge.copy(session, ref, PAGE, 'totp')],
      ['a code copy answer without its period', Buffer.from('{"type":"copied","what":"totp","remaining":3}'),
        (session, ref) => bridge.copy(session, ref, PAGE, 'totp')],
      ['a copy answer as a secret frame', frame('password', 'pw'),
        (session, ref) => bridge.copy(session, ref, PAGE, 'password')],
      ['a secret frame where JSON belongs', frame('password', 'pw'),
        (session) => bridge.candidates(session, PAGE)],
    ];
    for (const [name, plaintext, call] of cases) {
      it(name, async () => {
        const session = (await connect())[0]!.session!;
        const ref = (await bridge.candidates(session, PAGE)).candidates[0]!.ref;
        app.nextPlaintext = plaintext;
        expect(await code(call(session, ref))).toBe('PROTOCOL');
        expect(session.alive).toBe(false);
        expect(bridge.session(A)).toBeNull();
      });
    }
  });

  it('ends on a lock (clear LOCKED) and finds the instance locked afterwards', async () => {
    const session = (await connect())[0]!.session!;
    app.lock(A);
    expect(await code(bridge.candidates(session, PAGE))).toBe('LOCKED');
    expect(session.alive).toBe(false);
    expect(await bridge.status()).toEqual({ state: 'RUNNING', instances: [{ instance: A, state: 'LOCKED' }] });
    expect(bridge.session(A)).toBeNull();
  });

  it('ends when the relay says detached', async () => {
    const session = (await connect())[0]!.session!;
    app.portOf(A)!.detach(A);
    await Promise.resolve();
    expect(session.alive).toBe(false);
    expect(await code(bridge.candidates(session, PAGE))).toBe('SESSION_ENDED');
  });

  it('shows UNPAIRED for a removed pairing and never deletes the key on it', async () => {
    app.pairings.clear();
    const [connection] = await connect();
    expect(connection?.failure).toBe('UNPAIRED');
    expect(store.current).not.toBeNull();
  });

  it('reports NO_ACCESS for a vault without browser access', async () => {
    app.instances.get(A)!.browserAccess = false;
    expect((await connect())[0]?.failure).toBe('NO_ACCESS');
  });

  it('refuses a host that does not hold the pairing (wrong hello MAC)', async () => {
    app.rogue = true;
    expect((await connect())[0]?.failure).toBe('ROGUE');
    expect(app.portOf(A)).toBeUndefined();
  });

  it('refuses a session under another pairing key', async () => {
    store.current = { pairingId: store.current!.pairingId, key: await importPairingKey(new Uint8Array(32).fill(7)) };
    expect((await connect())[0]?.failure).toBe('ROGUE');
  });

  it('disconnects: tells the app with unpair and deletes the key', async () => {
    await connect();
    expect(await bridge.disconnect()).toBe(true);
    expect(app.pairings.size).toBe(0);
    expect(store.current).toBeNull();
  });

  it('disconnects locally when the app cannot be told', async () => {
    app.lock(A);
    expect(await bridge.disconnect()).toBe(false);
    expect(store.current).toBeNull();
    expect(app.pairings.size).toBe(1);
  });
});

describe('several instances', () => {
  it('opens one port for all of them and one session per unlocked instance', async () => {
    app.addInstance(A, 'UNLOCKED', [{ title: 'Work', username: 'w', password: 'p', host: 'example.com',
      matchedHost: 'example.com', match: 'exact' }], 'Work');
    app.addInstance(B, 'UNLOCKED', [{ title: 'Home', username: 'h', password: 'q', host: 'example.com',
      matchedHost: 'example.com', match: 'exact' }], 'Home');
    app.addInstance('1111111111111111', 'LOCKED');
    await paired();
    const connections = await connect();
    expect(connections.map((c) => [c.instance, c.failure])).toEqual([[A, null], [B, null]]);
    expect(app.portOf(A)).toBe(app.portOf(B));
    expect(app.ports).toHaveLength(1);
    const vaults = await Promise.all(connections.map((c) => bridge.candidates(c.session!, PAGE)));
    expect(vaults.map((v) => [v.vault, v.candidates[0]?.title])).toEqual([['Work', 'Work'], ['Home', 'Home']]);
    // a secret of one instance is asked of that instance's session
    const ref = vaults[1]!.candidates[0]!.ref;
    expect(await code(bridge.secret(bridge.session(A)!, ref, PAGE, 'password'))).toBe('NOT_FOUND');
    const secret = await bridge.secret(bridge.session(B)!, ref, PAGE, 'password');
    expect(decoder.decode(secret.secret.value)).toBe('q');
    secret.wipe();
  });

  it('drops the port of an instance that is gone', async () => {
    app.addInstance(A, 'UNLOCKED');
    app.addInstance(B, 'UNLOCKED');
    await paired();
    await connect();
    app.instances.delete(B);
    await connect();
    expect(bridge.session(B)).toBeNull();
    expect(bridge.session(A)).not.toBeNull();
  });
});

describe('one relay for the browser profile', () => {
  const C = '2222222222222222';
  const login = (title: string) => [{ title, username: 'u', password: `pw-${title}`, host: 'example.com',
    matchedHost: 'example.com', match: 'exact' as const }];

  beforeEach(async () => {
    app.addInstance(A, 'UNLOCKED', login('A'), 'A');
    app.addInstance(B, 'UNLOCKED', login('B'), 'B');
    app.addInstance(C, 'UNLOCKED', login('C'), 'C');
  });

  it('serves status, pairing, open and every session over one native port: one relay process', async () => {
    await bridge.pairBegin(await bridge.status(), 'Chrome', 'Chrome');
    await bridge.pairConfirm('482913');
    const connections = await connect();
    expect(connections.map((c) => c.failure)).toEqual([null, null, null]);
    for (const c of connections) {
      expect((await bridge.candidates(c.session!, PAGE)).vault).toBe(c.instance === A ? 'A' : c.instance === B ? 'B' : 'C');
    }
    app.lock(C);
    await bridge.openApp();
    await bridge.status();
    expect(app.ports).toHaveLength(1);
    expect(app.relaysRunning).toBe(1);
    expect(bridge.relayStarts).toBe(1);
    // before: one port for status and open, one per instance, one for the pairing, one for open: 3 + 3 here
  });

  it('shares one attach between views that overlap', async () => {
    await paired();
    const status = await bridge.status();
    const [first, second] = await Promise.all([bridge.connectAll(status), bridge.connectAll(status)]);
    expect(first.map((c) => c.failure)).toEqual([null, null, null]);
    expect(second.map((c) => c.session)).toEqual(first.map((c) => c.session));
    expect(app.attaches).toBe(3);
    expect(app.sessionsOpened).toBe(3);
  });

  it('a detach of one instance (lock, quit) leaves the others alone', async () => {
    await paired();
    const connections = await connect();
    app.portOf(B)!.detach(B);
    await settle();
    expect(bridge.session(B)).toBeNull();
    for (const instance of [A, C]) {
      const session = bridge.session(instance)!;
      expect((await bridge.candidates(session, PAGE)).candidates[0]?.title).toBe(instance === A ? 'A' : 'C');
    }
    expect(connections[1]!.session!.alive).toBe(false);
    // the next view attaches B again on the same port
    expect((await connect()).map((c) => c.failure)).toEqual([null, null, null]);
    expect(app.ports).toHaveLength(1);
  });

  it('a session that ends detaches its instance alone', async () => {
    await paired();
    await connect();
    app.tamperNext = true;
    expect(await code(bridge.candidates(bridge.session(A)!, PAGE))).toBe('SESSION_ENDED');
    await settle();
    expect(app.detaches).toEqual([A]);
    expect(app.portOf(A)).toBeUndefined();
    expect((await bridge.candidates(bridge.session(B)!, PAGE)).vault).toBe('B');
  });

  it('a channel that times out ends alone; the port and the other sessions stay', async () => {
    await paired();
    await connect();
    app.instances.get(A)!.silent = true;
    expect(await code(bridge.candidates(bridge.session(A)!, PAGE))).toBe('TIMEOUT');
    expect(bridge.session(A)).toBeNull();
    expect((await bridge.candidates(bridge.session(B)!, PAGE)).vault).toBe('B');
    expect(app.relaysRunning).toBe(1);
  });

  it('an answer of one instance under the name of another never opens there and ends that session', async () => {
    await paired();
    await connect();
    const a = bridge.session(A)!;
    const b = bridge.session(B)!;
    app.instances.get(B)!.silent = true; // B's request waits for its answer
    const fromB = code(bridge.candidates(b, PAGE));
    // B's sealed request must be on its way before A's answer is misrouted to it (else B asked nothing yet, and
    // the answer ends B's channel as one nobody asked for): wait for the message itself, not for a number of ticks
    const port = app.portOf(B)!;
    await vi.waitFor(() => {
      expect(port.sent.some((m) => m.instance === B && typeof m.message === 'object' && m.message !== null
        && 's' in m.message)).toBe(true);
    });
    app.misrouteNext = { from: A, to: B };
    const fromA = code(bridge.candidates(a, PAGE));
    // B takes A's sealed answer as its own: it does not open under B's key (I is in the key derivation)
    expect(await fromB).toBe('SESSION_ENDED');
    // A never gets its answer: it times out and ends; nothing of A was shown as B's
    expect(await fromA).toBe('TIMEOUT');
    expect(b.alive).toBe(false);
    expect((await bridge.candidates(bridge.session(C)!, PAGE)).vault).toBe('C');
  });

  it('an answer under the name of an instance that asked nothing ends that channel', async () => {
    await paired();
    await connect();
    const b = bridge.session(B)!;
    app.misrouteNext = { from: A, to: B };
    expect(await code(bridge.candidates(bridge.session(A)!, PAGE))).toBe('TIMEOUT');
    expect(b.alive).toBe(false);
    expect((await bridge.candidates(bridge.session(C)!, PAGE)).vault).toBe('C');
  });

  it('drops instance messages for an instance it has no channel for', async () => {
    await paired();
    await connect();
    const port = app.portOf(A)!;
    port.emit({ instance: '3333333333333333', message: { s: 1, c: 'AAAA' } });
    port.emit({ instance: 42, message: {} });
    expect((await bridge.candidates(bridge.session(A)!, PAGE)).vault).toBe('A');
  });

  it('ends a channel whose instance sends what nobody asked for', async () => {
    await paired();
    await connect();
    app.portOf(A)!.emit({ instance: A, message: { type: 'error', error: 'LOCKED' } });
    await settle();
    expect(bridge.session(A)).toBeNull();
    expect(bridge.session(B)?.alive).toBe(true);
  });

  it('refuses a second channel for an attached instance', async () => {
    await paired();
    await connect();
    const port = (bridge as unknown as { relay: { attach(i: string): Promise<unknown> } }).relay;
    expect(await code(port.attach(A))).toBe('ATTACHED');
  });
});

describe('the relay\'s own requests fail alone', () => {
  beforeEach(async () => {
    app.addInstance(A, 'UNLOCKED', [{ title: 'A', username: 'u', password: 'p', host: 'example.com',
      matchedHost: 'example.com', match: 'exact' }], 'A');
    await paired();
  });

  it('a status that times out ends no session, and its late answer is never taken for the next one', async () => {
    await connect();
    app.ownDelayMs = 350; // longer than the extension's 200 ms here
    expect(await code(bridge.status())).toBe('TIMEOUT');
    expect(bridge.session(A)?.alive).toBe(true);
    expect((await bridge.candidates(bridge.session(A)!, PAGE)).vault).toBe('A');
    app.ownDelayMs = 0;
    app.lock(A);
    // the late answer said UNLOCKED; this one, in its own place, says LOCKED
    expect(await bridge.status()).toEqual({ state: 'RUNNING', instances: [{ instance: A, state: 'LOCKED' }] });
    expect(bridge.relayStarts).toBe(1);
  });

  it('a relay that leaves many requests unanswered ends the port', async () => {
    await connect();
    app.ownSilent = true;
    for (let i = 0; i <= MAX_LATE; i++) {
      expect(await code(bridge.status())).toBe('TIMEOUT');
    }
    expect(app.ports[0]!.closed).toBe(true);
    expect(bridge.session(A)).toBeNull();
  });

  it('BUSY fails that request only', async () => {
    await connect();
    app.busy = true;
    expect(await code(bridge.status())).toBe('BUSY');
    app.busy = false;
    expect((await bridge.status()).state).toBe('RUNNING');
    expect(bridge.session(A)?.alive).toBe(true);
  });

  it('an attach answered after its timeout is detached again', async () => {
    const status = await bridge.status();
    app.ownDelayMs = 350;
    expect((await bridge.connectAll(status))[0]?.failure).toBe('TIMEOUT');
    app.ownDelayMs = 0;
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(app.detaches).toContain(A);
    expect(app.portOf(A)).toBeUndefined();
    expect((await bridge.connectAll(status))[0]?.failure).toBeNull();
  });

  it('an attached for another instance than asked is detached and refused', async () => {
    app.addInstance(B, 'UNLOCKED');
    app.attachAs = B;
    const status = await bridge.status();
    const connections = await bridge.connectAll(status);
    expect(connections.find((c) => c.instance === A)?.failure).toBe('PROTOCOL');
    await settle();
    expect(app.detaches).toContain(B);
  });
});

describe('attaches that overlap', () => {
  beforeEach(async () => {
    app.addInstance(A, 'UNLOCKED', [{ title: 'A', username: 'u', password: 'p', host: 'example.com',
      matchedHost: 'example.com', match: 'exact' }], 'A');
  });

  it('a view takes up the channel that Open Hatchlock attached, instead of a second attach', async () => {
    await paired();
    const [opened, connections] = await Promise.all([bridge.openApp(), bridge.status().then((s) => bridge.connectAll(s))]);
    expect(opened).toBe('opened');
    expect(connections.map((c) => c.failure)).toEqual([null]);
    await settle();
    expect(bridge.session(A)?.alive).toBe(true);
    expect((await bridge.candidates(bridge.session(A)!, PAGE)).vault).toBe('A');
  });

  it('a pairing waits for a session being opened on its instance', async () => {
    await paired();
    const status = await bridge.status();
    const opening = bridge.connectAll(status);
    await settle(); // the view is opening its session before the pairing starts
    const pending = await bridge.pairBegin(status, 'Chrome', 'Chrome');
    expect(pending.attemptsLeft).toBe(3);
    await opening;
    expect(app.attaches).toBe(2);
    await bridge.pairConfirm('482913');
    expect(bridge.session(A)?.alive).toBe(true);
  });
});

describe('pairing and views at the same time', () => {
  beforeEach(async () => {
    app.addInstance(A, 'UNLOCKED', [{ title: 'A', username: 'u', password: 'p', host: 'example.com',
      matchedHost: 'example.com', match: 'exact' }], 'A');
    await paired(); // re-pairing: a key is stored already
  });

  it('a view during pair.begin keeps off the pairing\'s channel and its attach', async () => {
    const status = await bridge.status();
    const begin = bridge.pairBegin(status, 'Chrome', 'Chrome');
    const during = bridge.connectAll(status);
    expect((await during).map((c) => c.failure)).toEqual(['PAIRING_BUSY']);
    await begin;
    expect(app.sessionsOpened).toBe(0); // no hello on the pairing's channel
    expect((await bridge.connectAll(status)).map((c) => c.failure)).toEqual(['PAIRING_BUSY']);
    await bridge.pairConfirm('482913');
    expect(bridge.session(A)?.alive).toBe(true);
    expect((await bridge.candidates(bridge.session(A)!, PAGE)).vault).toBe('A');
    expect(app.detaches).toEqual([]);
  });

  it('a view while pair.confirm opens the session waits for it and keeps its channel', async () => {
    const status = await bridge.status();
    await bridge.pairBegin(status, 'Chrome', 'Chrome');
    app.instances.get(A)!.delayMs = 30;
    const confirm = bridge.pairConfirm('482913');
    const sentHello = () => app.ports[0]!.sent.some((m) => (m.message as { type?: string } | undefined)?.type === 'hello');
    for (let i = 0; i < 100 && !sentHello(); i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(sentHello()).toBe(true);
    const views: Connection[] | null = await bridge.connectAll(status); // in the hello's round trip
    await confirm;
    expect(views?.map((c) => c.failure)).toEqual([null]);
    expect(views?.[0]?.session).toBe(bridge.session(A));
    expect(bridge.session(A)?.alive).toBe(true);
    expect(app.sessionsOpened).toBe(1);
    expect(app.detaches).toEqual([]);
  });

  it('a cancelled pairing frees its instance for views', async () => {
    const status = await bridge.status();
    await bridge.pairBegin(status, 'Chrome', 'Chrome');
    bridge.cancelPairing();
    expect((await bridge.connectAll(status)).map((c) => c.failure)).toEqual([null]);
  });
});

describe('the protocol version', () => {
  it('fails clearly against a relay of the first protocol', async () => {
    app.oldRelay = true;
    expect(await code(bridge.status())).toBe('PROTO_MISMATCH');
    expect(app.ports[0]!.closed).toBe(true);
  });

  it('fails clearly against a relay that names another version', async () => {
    app.relayProto = 3;
    expect(await code(bridge.status())).toBe('PROTO_MISMATCH');
    app.relayProto = 2;
    expect(await bridge.status()).toEqual({ state: 'NOT_RUNNING' });
    expect(bridge.relayStarts).toBe(2);
  });

  it('sends proto 2 with every request of the relay\'s own and nothing else', async () => {
    app.addInstance(A, 'UNLOCKED');
    await paired();
    await connect();
    const sent = app.ports[0]!.sent;
    expect(sent[0]).toEqual({ type: 'status', proto: 2 });
    expect(sent[1]).toEqual({ type: 'attach', proto: 2, instance: A });
    expect(Object.keys(sent[2]!)).toEqual(['instance', 'message']);
    expect(sent[2]!.message).toMatchObject({ type: 'hello', instance: A });
  });
});

describe('secret frames', () => {
  it('parses what and value, and refuses malformed frames', () => {
    const frame = secretFrame('password', new TextEncoder().encode('ß€'));
    const parsed = parseSecretFrame(frame)!;
    expect(parsed.what).toBe('password');
    expect(decoder.decode(parsed.value)).toBe('ß€');
    expect(parseSecretFrame(frame.slice(0, frame.length - 1))).toBeNull();
    expect(parseSecretFrame(new Uint8Array([...frame, 0]))).toBeNull();
    const first = frame.slice();
    first[0] = 1;
    expect(parseSecretFrame(first)).toBeNull();
    const empty = parseSecretFrame(secretFrame('username', new Uint8Array(0)))!;
    expect(empty.value.length).toBe(0);
  });
});

describe('lookalike', () => {
  const base = { type: 'candidates', vault: 'Personal', candidates: [] };
  const lookalike = (value: unknown, host = 'g1thub.com') =>
    parseCandidates(A, { ...base, lookalike: value }, host).lookalike;
  const of = (host: unknown, kind: unknown = 'strong') => lookalike({ host, kind });

  it('takes one canonical registrable domain and its kind from an answer without candidates', () => {
    expect(of('github.com')).toEqual({ host: 'github.com', kind: 'strong' });
    expect(of('github.com', 'weak')).toEqual({ host: 'github.com', kind: 'weak' });
    expect(lookalike({ host: 'example.co.uk', kind: 'weak' }, 'example.co')).toEqual({ host: 'example.co.uk',
      kind: 'weak' });
    expect(lookalike({ host: 'xn--fa-hia.de', kind: 'weak' }, 'fass.de')?.host).toBe('xn--fa-hia.de');
    expect(lookalike({ host: 'my_site.example', kind: 'weak' }, 'my-site.example')?.host).toBe('my_site.example');
    expect(parseCandidates(A, base, 'g1thub.com').lookalike).toBeNull();
  });

  it('ignores a malformed host without failing the answer', () => {
    for (const value of [42, null, true, {}, ['github.com'], '', 'github', 'GitHub.com', 'github.com.', '.github.com',
      'git hub.com', 'github.com/login', 'https://github.com', 'user@github.com', 'github.com:443', '1.2.3.4',
      '127.0.0.1', 'example.0x7f', '[::1]', 'g\u0456thub.com', 'xn--.com', `${'a'.repeat(64)}.com`,
      `${'a.'.repeat(126)}com`, 'a..com', '<b>github.com</b>']) {
      expect(of(value), JSON.stringify(value)).toBeNull();
    }
  });

  it('ignores anything but an object of exactly host and kind', () => {
    for (const value of ['github.com', ['github.com', 'strong'], null, 7, { host: 'github.com' },
      { kind: 'strong' }, { host: 'github.com', kind: 'STRONG' }, { host: 'github.com', kind: 'medium' },
      { host: 'github.com', kind: true }, { host: 'github.com', kind: 'strong', title: 'GitHub' }]) {
      expect(lookalike(value), JSON.stringify(value)).toBeNull();
    }
  });

  it('ignores the page\'s own host and its parent domains', () => {
    expect(of('github.com')).not.toBeNull();
    expect(lookalike({ host: 'github.com', kind: 'strong' }, 'github.com')).toBeNull();
    expect(lookalike({ host: 'github.com', kind: 'strong' }, 'gist.github.com')).toBeNull();
    expect(lookalike({ host: 'github.com', kind: 'strong' }, 'notgithub.com')).not.toBeNull();
  });

  it('ignores a lookalike beside candidates', () => {
    const answer = { ...base, lookalike: { host: 'github.com', kind: 'strong' }, candidates: [{ ref: 'r1',
      title: 'T', username: 'u', matchedHost: 'example.com', match: 'exact', reprompt: false, hasTotp: false }] };
    expect(parseCandidates(A, answer, 'example.com').lookalike).toBeNull();
  });

  it('comes through a session from the app', async () => {
    app.addInstance(A, 'UNLOCKED', []);
    app.instances.get(A)!.lookalikes = { 'g1thub.com': { host: 'github.com', kind: 'weak' },
      'bad.example': 'not a host' };
    await paired();
    const session = (await connect())[0]!.session!;
    const page = (host: string): PageInfo => ({ origin: `https://${host}`, scheme: 'https', host, port: 443 });
    expect(await bridge.candidates(session, page('g1thub.com'))).toMatchObject({ candidates: [],
      lookalike: { host: 'github.com', kind: 'weak' } });
    expect((await bridge.candidates(session, page('bad.example'))).lookalike).toBeNull();
    expect((await bridge.candidates(session, page('other.example'))).lookalike).toBeNull();
    expect(session.alive).toBe(true);
  });
});

describe('a login chosen in the app ("picked")', () => {
  const item = { ref: 'r1', title: 'Old', username: 'ann', matchedHost: 'new.example', match: 'picked',
    reprompt: false, hasTotp: false };
  const answer = (over: Record<string, unknown> = {}) => ({ type: 'candidates', vault: 'Personal',
    candidates: [{ ...item, ...over }] });

  it('is taken only for the page it was chosen for', () => {
    expect(parseCandidates(A, answer(), 'new.example').candidates[0]?.match).toBe('picked');
    expect(() => parseCandidates(A, answer(), 'other.example')).toThrow(BridgeFailure);
    expect(() => parseCandidates(A, answer({ match: 'chosen' }), 'new.example')).toThrow(BridgeFailure);
  });
});

describe('the password check of a candidate ("health")', () => {
  const item = { ref: 'r1', title: 'T', username: 'u', matchedHost: 'example.com', match: 'exact', reprompt: false,
    hasTotp: false };
  const parse = (health: unknown, over: Record<string, unknown> = {}) => parseCandidates(A, { type: 'candidates',
    vault: 'Personal', candidates: [{ ...item, health, ...over }] }, 'example.com').candidates[0]!.health;

  it('takes the known flags, in their order', () => {
    expect(parse(undefined)).toEqual([]);
    expect(parse(['weak'])).toEqual(['weak']);
    expect(parse(['weak', 'reused', 'old', 'breached'])).toEqual(['weak', 'reused', 'old', 'breached']);
    expect(parse(['breached', 'weak'])).toEqual(['weak', 'breached']);
  });

  it('drops an unknown flag of a later app', () => {
    expect(parse(['weak', 'expiring'])).toEqual(['weak']);
    expect(parse(['expiring'])).toEqual([]);
  });

  it('ignores a malformed value without failing the answer', () => {
    for (const bad of [null, 'weak', 1, true, { weak: true }, ['weak', 'weak'], [1], ['weak', null],
      ['weak', 'reused', 'old', 'breached', 'other'], [['weak']], ['WEAK']]) {
      expect(parse(bad)).toEqual([]);
    }
  });

  it('takes healthUnavailable only as true, and nothing else from it', () => {
    const view = (value: unknown) => parseCandidates(A, { type: 'candidates', vault: 'Personal', candidates: [item],
      healthUnavailable: value }, 'example.com');
    expect(view(true).healthUnavailable).toBe(true);
    for (const value of [false, 'true', 1, null, undefined, {}]) {
      expect(view(value).healthUnavailable).toBeUndefined();
    }
  });

  it('never has flags for a re-prompt login', () => {
    expect(parse(['weak', 'breached'], { reprompt: true })).toEqual([]);
    expect(parseHealth(['weak'], true)).toEqual([]);
  });

  it('carries nothing but the flags', () => {
    const health = parse(['weak', 'reused']);
    expect(Object.keys(parseCandidates(A, { type: 'candidates', vault: 'Personal', candidates: [{ ...item,
      health: ['weak'], password: 'x', score: 12, count: 3 }] }, 'example.com').candidates[0]!).sort())
      .toEqual(['hasTotp', 'health', 'instance', 'match', 'matchedHost', 'ref', 'reprompt', 'title', 'username']);
    expect(health.every((f) => typeof f === 'string')).toBe(true);
  });

  it('comes through a session, and health.show sends only the ref and the origin', async () => {
    app.addInstance(A, 'UNLOCKED', [
      { title: 'Weak', username: 'ann', password: 'pw', host: 'example.com', matchedHost: 'example.com',
        match: 'exact', health: ['weak', 'reused'] },
      { title: 'Broken', username: 'bob', password: 'pw', host: 'example.com', matchedHost: 'example.com',
        match: 'exact', health: 'weak' },
    ]);
    await paired();
    const session = (await connect())[0]!.session!;
    const page: PageInfo = { origin: 'https://example.com', scheme: 'https', host: 'example.com', port: 443 };
    const view = await bridge.candidates(session, page);
    expect(view.candidates.map((c) => c.health)).toEqual([['weak', 'reused'], []]);
    expect(session.alive).toBe(true);
    await bridge.showHealth(session, view.candidates[0]!.ref, page);
    expect(app.requests.at(-1)).toEqual({ type: 'health.show', ref: view.candidates[0]!.ref, scheme: 'https',
      host: 'example.com', port: 443 });
    expect(app.log).toContain('app:health:Weak');
    expect(await code(bridge.showHealth(session, 'unknown-ref', page))).toBe('NOT_FOUND');
    app.instances.get(A)!.healthError = 'RATE_LIMITED';
    expect(await code(bridge.showHealth(session, view.candidates[0]!.ref, page))).toBe('RATE_LIMITED');
    expect(session.alive).toBe(true);
  });
});
