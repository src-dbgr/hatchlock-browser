/**
 * A fake relay and app for the protocol tests, written against API.md with Node's own crypto (hkdfSync, createHmac,
 * createCipheriv), not WebCrypto, so the extension's implementation is checked against a second one.
 */
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import type { NativePort } from '../src/bridge/relay';

export interface FakeLogin {
  title: string;
  username: string;
  password: string;
  matchedHost: string;
  match: 'exact' | 'site';
  host: string;
  reprompt?: boolean;
  totp?: string;
}

export interface FakeInstance {
  handle: string;
  state: 'LOCKED' | 'UNLOCKED';
  vault: string;
  logins: FakeLogin[];
  browserAccess: boolean;
  /** Answers every secret with this error (CONFIRM_IN_APP, REPROMPT, RATE_LIMITED …). */
  secretError?: string;
  /** The `lookalike` of a page host without candidates (any value, to test malformed ones). */
  lookalikes?: Record<string, unknown>;
}

const ascii = (s: string) => Buffer.from(s, 'ascii');
const zero = Buffer.alloc(1);

function nonce(dir: number, s: number): Buffer {
  const out = Buffer.alloc(12);
  out[0] = dir;
  out.writeUIntBE(s, 6, 6);
  return out;
}

export function gcm(key: Buffer, dir: number, s: number, plaintext: Buffer): Buffer {
  const cipher = createCipheriv('aes-256-gcm', key, nonce(dir, s));
  return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
}

function ungcm(key: Buffer, dir: number, s: number, sealed: Buffer): Buffer {
  const decipher = createDecipheriv('aes-256-gcm', key, nonce(dir, s));
  decipher.setAuthTag(sealed.subarray(sealed.length - 16));
  return Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()]);
}

export function frame(what: string, value: string): Buffer {
  const w = ascii(what);
  const v = Buffer.from(value, 'utf8');
  const out = Buffer.alloc(9 + w.length + v.length);
  out[0] = 0;
  out.writeUInt32BE(w.length, 1);
  w.copy(out, 5);
  out.writeUInt32BE(v.length, 5 + w.length);
  v.copy(out, 9 + w.length);
  return out;
}

type Msg = Record<string, unknown>;

interface Session {
  kenc: Buffer;
  pairingId: string;
  sent: number;
  received: number;
  refs: Map<string, { login: FakeLogin; origin: string }>;
}

/** One connection of the relay to one instance: the app's side of the bridge protocol. */
class AppConnection {
  session: Session | null = null;
  pending: { code: string; attempts: number } | null = null;
  lastSealed: Msg | null = null;

  constructor(readonly app: FakeHatchlock, readonly instance: FakeInstance) {
  }

  handle(m: Msg): Msg | null {
    const app = this.app;
    if ('s' in m || 'c' in m) {
      return this.sealed(m);
    }
    switch (m.type) {
      case 'status':
        return { type: 'status', instance: this.instance.handle, state: this.instance.state };
      case 'open':
        app.opened++;
        return { type: 'ok' };
      case 'pair.begin':
        if (this.instance.state !== 'UNLOCKED') return err('LOCKED');
        if (app.pairingBusy) return err('PAIRING_BUSY');
        app.lastPairBegin = m;
        this.pending = { code: app.code, attempts: 0 };
        return { type: 'pair.pending', expires: '2026-12-10T10:02:00Z', attempts: 3 };
      case 'pair.confirm': {
        if (this.pending === null) return err('NO_PENDING_PAIRING');
        if (m.code !== this.pending.code) {
          this.pending.attempts++;
          if (this.pending.attempts >= 3) {
            this.pending = null;
            return err('PAIRING_FAILED');
          }
          return { ...err('WRONG_CODE'), attemptsLeft: 3 - this.pending.attempts };
        }
        this.pending = null;
        const pairingId = randomBytes(16).toString('hex');
        const key = randomBytes(32);
        app.pairings.set(pairingId, { key, caller: app.caller });
        return { type: 'paired', pairingId, key: key.toString('base64') };
      }
      case 'hello':
        return this.hello(m);
      default:
        return err('BAD_REQUEST');
    }
  }

  private hello(m: Msg): Msg {
    const app = this.app;
    this.session = null;
    if (this.instance.state !== 'UNLOCKED') return err('LOCKED');
    if (m.instance !== this.instance.handle) return err('WRONG_INSTANCE');
    const pairing = app.pairings.get(String(m.pairingId));
    if (pairing === undefined || pairing.caller !== app.caller) return err('UNPAIRED');
    if (!this.instance.browserAccess) return err('NO_ACCESS');
    const ne = Buffer.from(String(m.nonce), 'base64');
    const na = randomBytes(32);
    const salt = Buffer.concat([ne, na]);
    const info = (label: string) => Buffer.concat([ascii(label), zero, ascii(this.instance.handle), zero,
      ascii(app.caller)]);
    const kh = Buffer.from(hkdfSync('sha256', pairing.key, salt, info('hatchlock/bridge/v1/hello'), 32));
    const kenc = Buffer.from(hkdfSync('sha256', pairing.key, salt, info('hatchlock/bridge/v1/session'), 32));
    const transcript = Buffer.concat([ascii('hello'), zero, ascii(this.instance.handle), zero, ascii(app.caller), zero,
      ascii(String(m.pairingId)), ne, na]);
    let mac = createHmac('sha256', kh).update(transcript).digest();
    if (app.rogue) {
      mac = randomBytes(32);
    }
    this.session = { kenc, pairingId: String(m.pairingId), sent: 0, received: 0, refs: new Map() };
    app.sessionsOpened++;
    return { type: 'hello', nonce: na.toString('base64'), mac: mac.toString('base64') };
  }

  private seal(plaintext: Buffer): Msg {
    const session = this.session!;
    session.sent++;
    const app = this.app;
    let key = session.kenc;
    if (app.wrongKeyNext) {
      app.wrongKeyNext = false;
      key = randomBytes(32);
    }
    const sealed = gcm(key, 0x02, session.sent, plaintext);
    if (app.tamperNext) {
      app.tamperNext = false;
      sealed[0]! ^= 1;
    }
    let s = session.sent;
    if (app.replayNext && this.lastSealed !== null) {
      app.replayNext = false;
      return this.lastSealed;
    }
    if (app.skipNext) {
      app.skipNext = false;
      s += 1;
    }
    const out = { s, c: sealed.toString('base64') };
    this.lastSealed = out;
    return out;
  }

  private sealed(m: Msg): Msg {
    const session = this.session;
    if (session === null) return err('NO_SESSION');
    const end = (code: string) => {
      this.session = null;
      return err(code);
    };
    if (Object.keys(m).length !== 2 || m.s !== session.received + 1 || typeof m.c !== 'string') {
      return end('SESSION_ENDED');
    }
    let plaintext: Buffer;
    try {
      plaintext = ungcm(session.kenc, 0x01, m.s, Buffer.from(m.c, 'base64'));
    } catch {
      return end('SESSION_ENDED');
    }
    session.received = m.s;
    if (this.instance.state !== 'UNLOCKED') return end('LOCKED');
    if (!this.app.pairings.has(session.pairingId)) return end('UNPAIRED');
    const request = JSON.parse(plaintext.toString('utf8')) as Msg;
    this.app.requests.push(request);
    if (request.type === 'unpair') {
      this.app.pairings.delete(session.pairingId);
      const answer = this.seal(Buffer.from('{"type":"ok"}'));
      this.session = null;
      return answer;
    }
    if (this.app.nextPlaintext !== null) {
      const plaintext = this.app.nextPlaintext;
      this.app.nextPlaintext = null;
      return this.seal(plaintext);
    }
    if (!this.instance.browserAccess) return this.seal(json(err('NO_ACCESS')));
    const origin = `${String(request.scheme)}://${String(request.host)}:${String(request.port)}`;
    switch (request.type) {
      case 'candidates': {
        const candidates = this.instance.logins.filter((l) => l.host === request.host).map((login) => {
          const ref = randomBytes(16).toString('base64url');
          session.refs.set(ref, { login, origin });
          return { ref, title: login.title, username: login.username, matchedHost: login.matchedHost,
            match: login.match, reprompt: login.reprompt === true, hasTotp: login.totp !== undefined };
        });
        const lookalike = this.instance.lookalikes?.[String(request.host)];
        return this.seal(json({ type: 'candidates', vault: this.instance.vault, candidates,
          ...(lookalike === undefined ? {} : { lookalike }) }));
      }
      case 'secret':
      case 'copyTotp': {
        const ref = session.refs.get(String(request.ref));
        if (ref === undefined || ref.origin !== origin) return this.seal(json(err('NOT_FOUND')));
        const what = request.type === 'copyTotp' ? 'totp' : String(request.what);
        if (what !== 'username' && this.instance.secretError !== undefined) {
          return this.seal(json(err(this.instance.secretError)));
        }
        if (what === 'totp' && ref.login.totp === undefined) return this.seal(json(err('NO_TOTP')));
        if (request.type === 'copyTotp') {
          this.app.copied.push(ref.login.totp!);
          return this.seal(json({ type: 'ok' }));
        }
        const value = what === 'username' ? ref.login.username : what === 'password' ? ref.login.password
          : ref.login.totp!;
        return this.seal(frame(this.app.wrongWhat ? 'other' : what, value));
      }
      default:
        return this.seal(json(err('BAD_REQUEST')));
    }
  }
}

function err(code: string): Msg {
  return { type: 'error', error: code };
}

function json(m: Msg): Buffer {
  return Buffer.from(JSON.stringify(m), 'utf8');
}

/** The relay of one native port: answers status, attach and open, then forwards to one instance. */
class FakePort implements NativePort {
  private messageListeners: ((m: unknown) => void)[] = [];
  private disconnectListeners: ((e: string | null) => void)[] = [];
  connection: AppConnection | null = null;
  closed = false;
  readonly sent: Msg[] = [];

  constructor(readonly app: FakeHatchlock, connectError: string | null) {
    if (connectError !== null) {
      queueMicrotask(() => this.disconnect(connectError));
    }
  }

  send(message: Record<string, unknown>): void {
    if (this.closed) throw new Error('closed');
    const copy = JSON.parse(JSON.stringify(message)) as Msg; // as native messaging serialises it
    this.sent.push(copy);
    queueMicrotask(() => this.receive(copy));
  }

  close(): void {
    this.closed = true;
    this.connection = null;
  }

  onMessage(listener: (message: unknown) => void): void {
    this.messageListeners.push(listener);
  }

  onDisconnect(listener: (error: string | null) => void): void {
    this.disconnectListeners.push(listener);
  }

  /** The browser ends the port (the relay exited). */
  disconnect(error: string | null): void {
    if (this.closed) return;
    this.closed = true;
    for (const l of this.disconnectListeners) l(error);
  }

  /** The instance closed the connection: the relay says `detached`. */
  detach(): void {
    const handle = this.connection?.instance.handle;
    this.connection = null;
    this.emit({ type: 'detached', instance: handle });
  }

  emit(m: Msg): void {
    if (this.closed || this.app.silent) return;
    for (const l of this.messageListeners) l(JSON.parse(JSON.stringify(m)));
  }

  private receive(m: Msg): void {
    if (this.closed) return;
    const app = this.app;
    if (this.connection !== null) {
      const answer = this.connection.handle(m);
      if (answer !== null) this.emit(answer);
      return;
    }
    switch (m.type) {
      case 'status': {
        const live = [...app.instances.values()];
        this.emit(live.length === 0 ? { type: 'status', state: 'NOT_RUNNING' }
          : { type: 'status', state: 'RUNNING', instances: live.map((i) => ({ instance: i.handle, state: i.state })) });
        return;
      }
      case 'attach': {
        const instance = app.instances.get(String(m.instance));
        if (instance === undefined) {
          this.emit(err('NOT_RUNNING'));
          return;
        }
        this.connection = new AppConnection(app, instance);
        app.connections.push(this.connection);
        this.emit({ type: 'attached', instance: instance.handle });
        return;
      }
      case 'open':
        if (app.instances.size > 0) {
          this.emit(err('RUNNING'));
          return;
        }
        app.starts++;
        this.emit(app.startError === null ? { type: 'ok' } : err(app.startError));
        return;
      default:
        this.emit(err('NOT_ATTACHED'));
    }
  }
}

export class FakeHatchlock {
  readonly instances = new Map<string, FakeInstance>();
  readonly pairings = new Map<string, { key: Buffer; caller: string }>();
  readonly ports: FakePort[] = [];
  readonly connections: AppConnection[] = [];
  readonly requests: Msg[] = [];
  readonly copied: string[] = [];
  code = '482913';
  caller = 'chromium:abcdefghijklmnopabcdefghijklmnop';
  connectError: string | null = null;
  startError: string | null = null;
  pairingBusy = false;
  rogue = false;
  silent = false;
  tamperNext = false;
  replayNext = false;
  skipNext = false;
  wrongKeyNext = false;
  wrongWhat = false;
  /** The plaintext of the next sealed answer, whatever was asked (a misbehaving app). */
  nextPlaintext: Buffer | null = null;
  opened = 0;
  starts = 0;
  sessionsOpened = 0;
  lastPairBegin: Msg | null = null;

  addInstance(handle: string, state: 'LOCKED' | 'UNLOCKED', logins: FakeLogin[] = [], vault = 'Personal'): FakeInstance {
    const instance: FakeInstance = { handle, state, vault, logins, browserAccess: true };
    this.instances.set(handle, instance);
    return instance;
  }

  /** A pairing the app already knows, with its key for the extension. */
  pair(): { pairingId: string; key: Buffer } {
    const pairingId = randomBytes(16).toString('hex');
    const key = randomBytes(32);
    this.pairings.set(pairingId, { key, caller: this.caller });
    return { pairingId, key };
  }

  readonly connect = (): NativePort => {
    const port = new FakePort(this, this.connectError);
    this.ports.push(port);
    return port;
  };

  /** Locks an instance: its sessions end at their next request with LOCKED. */
  lock(handle: string): void {
    this.instances.get(handle)!.state = 'LOCKED';
  }

  /** Forgets every session, as the app does when it removes a pairing: the next sealed request gets NO_SESSION. */
  dropSessions(): void {
    for (const connection of this.connections) {
      connection.session = null;
    }
  }

  portOf(handle: string): FakePort | undefined {
    return this.ports.find((p) => !p.closed && p.connection?.instance.handle === handle);
  }
}
