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
  match: 'exact' | 'site' | 'picked';
  host: string;
  reprompt?: boolean;
  totp?: string;
  /** The `health` of its candidate, as given (any value, to test malformed ones); absent when undefined. */
  health?: unknown;
}

/** A card or an identity (concept 5.7): what `items` lists, and the parts `values` gives. */
export interface FakeItem {
  kind: 'card' | 'identity';
  title: string;
  brand?: string;
  last4?: string;
  reprompt?: boolean;
  /** The value of each part (autocomplete token) the entry has. */
  values: Record<string, string>;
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
  /** Answers every `copy` of a password or a code with this error (RATE_LIMITED, CONFIRM_IN_APP …). */
  copyError?: string;
  /** Answers every `health.show` with this error (RATE_LIMITED …). */
  healthError?: string;
  /** Answers every `pick` with this error (PICK_BUSY, LOOKALIKE …). */
  pickError?: string;
  /** Cards and identities. */
  items?: FakeItem[];
  /** Answers every `items` with this error. */
  itemsError?: string;
  /** Answers nothing (a hung instance). */
  silent?: boolean;
  /** Answers after this many milliseconds (a slow instance). */
  delayMs?: number;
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
  itemRefs: Map<string, { item: FakeItem; origin: string }>;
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
    if (this.instance.silent === true) return null;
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
    this.session = { kenc, pairingId: String(m.pairingId), sent: 0, received: 0, refs: new Map(), itemRefs: new Map() };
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
    let request: Msg;
    let value: Buffer | null = null;
    if (plaintext[0] === 0) {
      // a request frame: 0x00, length + JSON head, length + value
      const headLength = plaintext.readUInt32BE(1);
      const valueLength = plaintext.readUInt32BE(5 + headLength);
      if (9 + headLength + valueLength !== plaintext.length) return this.seal(json(err('BAD_REQUEST')));
      request = JSON.parse(plaintext.subarray(5, 5 + headLength).toString('utf8')) as Msg;
      value = Buffer.from(plaintext.subarray(9 + headLength));
      if (request.type !== 'save') return this.seal(json(err('BAD_REQUEST')));
    } else {
      request = JSON.parse(plaintext.toString('utf8')) as Msg;
      if (request.type === 'save') return this.seal(json(err('BAD_REQUEST')));
    }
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
            match: login.match, reprompt: login.reprompt === true, hasTotp: login.totp !== undefined,
            ...(login.health === undefined ? {} : { health: login.health }) };
        });
        const lookalike = this.instance.lookalikes?.[String(request.host)];
        return this.seal(json({ type: 'candidates', vault: this.instance.vault, candidates,
          ...(lookalike === undefined ? {} : { lookalike }) }));
      }
      case 'secret':
      case 'copy':
      case 'copyTotp': {
        const ref = session.refs.get(String(request.ref));
        if (ref === undefined || ref.origin !== origin) return this.seal(json(err('NOT_FOUND')));
        const what = request.type === 'copyTotp' ? 'totp' : String(request.what);
        if (!['username', 'password', 'totp'].includes(what)) return this.seal(json(err('BAD_REQUEST')));
        if (what !== 'username' && this.instance.secretError !== undefined) {
          return this.seal(json(err(this.instance.secretError)));
        }
        if (what === 'totp' && ref.login.totp === undefined) return this.seal(json(err('NO_TOTP')));
        if (what !== 'username' && request.type !== 'secret' && this.instance.copyError !== undefined) {
          return this.seal(json(err(this.instance.copyError)));
        }
        if (what !== 'username' && this.app.secretSpacingMs !== null) {
          // as the app's budget: one secret (a password or a code, released or copied) a second
          const at = this.app.clock();
          if (this.app.lastSecretAt !== null && at - this.app.lastSecretAt < this.app.secretSpacingMs) {
            return this.seal(json(err('RATE_LIMITED')));
          }
          this.app.lastSecretAt = at;
        }
        if (request.type === 'copyTotp') {
          this.app.copied.push(ref.login.totp!);
          return this.seal(json({ type: 'ok' }));
        }
        if (request.type === 'copy' && what !== 'username' && ref.login.match === 'site'
          && request.confirmed !== true) {
          return this.seal(json(err('CONFIRM_SITE'))); // as the app: a site match only after the confirmation
        }
        if (request.type === 'copy') {
          // as the app: the value goes onto its own clipboard, the answer names only what (and a code's time)
          this.app.copied.push(what === 'username' ? ref.login.username : what === 'password' ? ref.login.password
            : ref.login.totp!);
          return this.seal(json({ type: 'copied', what, ...(what === 'totp' ? { period: 30, remaining: 17 } : {}) }));
        }
        const value = what === 'username' ? ref.login.username : what === 'password' ? ref.login.password
          : ref.login.totp!;
        return this.seal(frame(this.app.wrongWhat ? 'other' : what, value));
      }
      case 'save':
      case 'generate': {
        if (!this.app.writeScope) return this.seal(json(err('NO_WRITE')));
        if (this.app.writeError !== null) return this.seal(json(err(this.app.writeError)));
        const target = this.instance.logins.find((l) => l.host === request.host && l.match === 'exact'
          && l.username === request.username);
        const token = randomBytes(16).toString('base64url');
        const password = value === null ? null : value.toString('utf8');
        if (password !== null) this.app.received.push(password);
        this.app.proposals.set(token, { kind: String(request.type), host: String(request.host),
          username: String(request.username), password, target, instance: this.instance });
        return this.seal(json({ type: 'proposal', token, kind: request.type, action: target === undefined ? 'create'
          : 'update', title: target?.title ?? request.host, username: request.username, host: request.host }));
      }
      case 'write.confirm': {
        const p = this.app.proposals.get(String(request.token));
        if (p === undefined || p.host !== request.host) return this.seal(json(err('NOT_FOUND')));
        this.app.proposals.delete(String(request.token));
        if (this.app.confirmError !== null) return this.seal(json(err(this.app.confirmError)));
        if (p.kind === 'save') {
          let action = 'created';
          if (p.target !== undefined) {
            action = p.target.password === p.password ? 'unchanged' : 'updated';
            p.target.password = p.password!;
          } else {
            this.instance.logins.push({ title: p.host, username: p.username, password: p.password!, host: p.host,
              matchedHost: p.host, match: 'exact' });
          }
          this.app.log.push(`app:${action}`);
          // as the app: an unchanged password is answered as updated (no equality oracle)
          return this.seal(json({ type: 'saved', action: action === 'created' ? 'created' : 'updated',
            title: p.target?.title ?? p.host }));
        }
        const generated = `generated-${randomBytes(6).toString('hex')}`;
        if (p.target !== undefined) {
          p.target.password = generated;
        } else {
          this.instance.logins.push({ title: p.host, username: p.username, password: generated, host: p.host,
            matchedHost: p.host, match: 'exact' });
        }
        this.app.generated.push(generated);
        this.app.log.push('app:generated');
        return this.seal(frame('password', generated));
      }
      case 'write.cancel':
        this.app.proposals.delete(String(request.token));
        return this.seal(json({ type: 'ok' }));
      case 'pick':
        if (Object.keys(request).length !== 4) return this.seal(json(err('BAD_REQUEST')));
        if (this.instance.pickError !== undefined) return this.seal(json(err(this.instance.pickError)));
        return this.seal(json({ type: 'pick.pending', expires: '2026-12-10T10:02:00Z' }));
      case 'items': {
        if (Object.keys(request).length !== 5 || !Array.isArray(request.kinds)) {
          return this.seal(json(err('BAD_REQUEST')));
        }
        if (this.instance.itemsError !== undefined) return this.seal(json(err(this.instance.itemsError)));
        const kinds = request.kinds as string[];
        if (kinds.includes('card') && request.scheme !== 'https') return this.seal(json(err('NOT_SECURE')));
        const answer: Msg = { type: 'items', vault: this.instance.vault };
        for (const kind of ['card', 'identity'] as const) {
          if (!kinds.includes(kind)) continue;
          answer[kind === 'card' ? 'cards' : 'identities'] = (this.instance.items ?? []).filter((i) => i.kind === kind)
            .slice(0, 10).map((item) => {
              const ref = randomBytes(16).toString('base64url');
              session.itemRefs.set(ref, { item, origin });
              return { ref, title: item.title, ...(kind === 'card' && item.brand !== undefined ? { brand: item.brand } : {}),
                ...(kind === 'card' && item.last4 !== undefined ? { last4: item.last4 } : {}),
                reprompt: item.reprompt === true };
            });
        }
        return this.seal(json(answer));
      }
      case 'values': {
        if (Object.keys(request).length !== 6 || !Array.isArray(request.parts)) {
          return this.seal(json(err('BAD_REQUEST')));
        }
        const ref = session.itemRefs.get(String(request.ref));
        if (ref === undefined || ref.origin !== origin) return this.seal(json(err('NOT_FOUND')));
        if (ref.item.kind === 'card' && request.scheme !== 'https') return this.seal(json(err('NOT_SECURE')));
        if (ref.item.reprompt === true) return this.seal(json(err('REPROMPT')));
        // as the app: every card fill needs the user's click in the app; identities the pairing's scope
        if (ref.item.kind === 'card' && !this.app.cardAllowed) return this.seal(json(err('CONFIRM_IN_APP')));
        if (ref.item.kind === 'identity' && !this.app.identitiesAllowed) return this.seal(json(err('NO_IDENTITIES')));
        if (this.instance.secretError !== undefined) return this.seal(json(err(this.instance.secretError)));
        const parts = (request.parts as string[]).filter((p) => Object.hasOwn(ref.item.values, p));
        if (parts.length === 0) return this.seal(json(err('NO_VALUE')));
        this.app.valuesAsked.push([...(request.parts as string[])]);
        const body = Buffer.concat(parts.map((p) => {
          const name = ascii(p);
          const value = Buffer.from(ref.item.values[p]!, 'utf8');
          const out = Buffer.alloc(8 + name.length + value.length);
          out.writeUInt32BE(name.length, 0);
          name.copy(out, 4);
          out.writeUInt32BE(value.length, 4 + name.length);
          value.copy(out, 8 + name.length);
          return out;
        }));
        const extra = this.app.extraPart === null ? Buffer.alloc(0) : (() => {
          const name = ascii(this.app.extraPart);
          const value = Buffer.from('1234', 'utf8');
          const out = Buffer.alloc(8 + name.length + value.length);
          out.writeUInt32BE(name.length, 0);
          name.copy(out, 4);
          out.writeUInt32BE(value.length, 4 + name.length);
          value.copy(out, 8 + name.length);
          return out;
        })();
        const what = ascii(this.app.wrongWhat ? 'other' : ref.item.kind);
        const value = Buffer.concat([body, extra]);
        const out = Buffer.alloc(9 + what.length + value.length);
        out[0] = 0;
        out.writeUInt32BE(what.length, 1);
        what.copy(out, 5);
        out.writeUInt32BE(value.length, 5 + what.length);
        value.copy(out, 9 + what.length);
        return this.seal(out);
      }
      case 'health.show': {
        if (Object.keys(request).length !== 5) return this.seal(json(err('BAD_REQUEST')));
        const ref = session.refs.get(String(request.ref));
        if (ref === undefined || ref.origin !== origin) return this.seal(json(err('NOT_FOUND')));
        if (this.instance.healthError !== undefined) return this.seal(json(err(this.instance.healthError)));
        this.app.log.push(`app:health:${ref.login.title}`);
        return this.seal(json({ type: 'ok' }));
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

/**
 * The relay of one native port (protocol 2): answers status, open, attach and detach with `"proto":2`, and
 * forwards each instance message to that instance's connection and its answer back in the same envelope.
 */
class FakePort implements NativePort {
  private messageListeners: ((m: unknown) => void)[] = [];
  private disconnectListeners: ((e: string | null) => void)[] = [];
  readonly connections = new Map<string, AppConnection>();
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
    this.connections.clear();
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

  /** One instance closed its connection (lock, quit): the relay says `detached` for it alone. */
  detach(handle: string): void {
    this.connections.delete(handle);
    this.emit(this.own({ type: 'detached', instance: handle }));
  }

  /** A message of the relay's own: with `"proto":2`, or as a relay of the first protocol without it. */
  own(m: Msg): Msg {
    return this.app.oldRelay ? m : { type: m.type, proto: this.app.relayProto, ...m };
  }

  emit(m: Msg): void {
    if (this.closed || this.app.silent) return;
    for (const l of this.messageListeners) l(JSON.parse(JSON.stringify(m)));
  }

  private receive(m: Msg): void {
    if (this.closed) return;
    const app = this.app;
    if (Object.keys(m).length === 2 && typeof m.instance === 'string' && 'message' in m) {
      const connection = this.connections.get(m.instance);
      if (connection === undefined) {
        this.emit({ instance: m.instance, message: err('NOT_ATTACHED') });
        return;
      }
      const answer = connection.handle(m.message as Msg);
      if (answer === null) return;
      const delay = connection.instance.delayMs ?? 0;
      if (delay > 0) {
        const instance = m.instance;
        setTimeout(() => this.emit({ instance, message: answer }), delay);
        return;
      }
      let label = m.instance;
      if (app.misrouteNext !== null && app.misrouteNext.from === m.instance) {
        label = app.misrouteNext.to; // a broken relay: the answer of one instance under the name of another
        app.misrouteNext = null;
      }
      this.emit({ instance: label, message: answer });
      return;
    }
    // the relay's own requests: answered one by one, in order, after the delay of their time
    const delay = app.ownDelayMs;
    this.ownChain = this.ownChain.then(() => new Promise<void>((resolve) => {
      if (delay === 0) {
        resolve();
      } else {
        setTimeout(resolve, delay);
      }
    })).then(() => {
      if (!this.closed && !app.ownSilent) this.own2(m);
    });
  }

  private ownChain: Promise<void> = Promise.resolve();

  private own2(m: Msg): void {
    const app = this.app;
    if (app.busy) {
      this.emit(this.own(err('BUSY')));
      return;
    }
    if (!app.oldRelay && m.proto !== 2) {
      this.emit(this.own(err('PROTO_MISMATCH')));
      return;
    }
    switch (m.type) {
      case 'status': {
        const live = [...app.instances.values()];
        this.emit(this.own(live.length === 0 ? { type: 'status', state: 'NOT_RUNNING' }
          : { type: 'status', state: 'RUNNING', instances: live.map((i) => ({ instance: i.handle, state: i.state })) }));
        return;
      }
      case 'attach': {
        const handle = String(m.instance);
        const instance = app.instances.get(handle);
        if (this.connections.has(handle)) {
          this.emit(this.own(err('ATTACHED')));
          return;
        }
        if (this.connections.size >= 8) {
          this.emit(this.own(err('TOO_MANY')));
          return;
        }
        if (instance === undefined) {
          this.emit(this.own(err('NOT_RUNNING')));
          return;
        }
        const connection = new AppConnection(app, instance);
        this.connections.set(handle, connection);
        app.connections.push(connection);
        app.attaches++;
        this.emit(this.own({ type: 'attached', instance: app.attachAs ?? handle }));
        if (app.attachAs !== null) {
          this.connections.set(app.attachAs, connection);
          app.attachAs = null;
        }
        return;
      }
      case 'detach':
        this.connections.delete(String(m.instance));
        app.detaches.push(String(m.instance));
        this.emit(this.own({ type: 'ok' }));
        return;
      case 'open':
        if (app.instances.size > 0) {
          this.emit(this.own(err('RUNNING')));
          return;
        }
        app.starts++;
        this.emit(this.own(app.startError === null ? { type: 'ok' } : err(app.startError)));
        return;
      default:
        this.emit(this.own(err('BAD_REQUEST')));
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
  /** The parts of every `values` request, as asked. */
  readonly valuesAsked: string[][] = [];
  /** Whether the user allowed the next card fill in the app, and whether the pairing may fill identities. */
  cardAllowed = true;
  identitiesAllowed = true;
  /** A part the app adds to a `values` answer that was not asked for (a misbehaving app). */
  extraPart: string | null = null;
  /** Writes (concept 9): whether the pairing may save, the proposals waiting, what was received and generated. */
  writeScope = true;
  writeError: string | null = null;
  confirmError: string | null = null;
  readonly proposals = new Map<string, { kind: string; host: string; username: string; password: string | null;
    target: FakeLogin | undefined; instance: FakeInstance }>();
  readonly received: string[] = [];
  readonly generated: string[] = [];
  /** What happened, in order, across the app and the test's injector (the entry exists before the fill). */
  readonly log: string[] = [];
  code = '482913';
  /** The app's budget of one secret a second, on `clock` (off: null). */
  secretSpacingMs: number | null = null;
  clock: () => number = () => Date.now();
  lastSecretAt: number | null = null;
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
  /** A relay of the first protocol: its answers carry no `proto`. */
  oldRelay = false;
  /** The `proto` the relay's own answers name. */
  relayProto = 2;
  /** The next answer of instance `from` goes out under the name of instance `to` (a misbehaving relay). */
  misrouteNext: { from: string; to: string } | null = null;
  attaches = 0;
  /** Delay of every answer to the relay's own requests (they stay in order). */
  ownDelayMs = 0;
  /** The relay answers none of its own requests (but forwards instance messages). */
  ownSilent = false;
  /** The relay answers its own requests with BUSY. */
  busy = false;
  /** The next `attached` names this instance instead of the one asked for (a broken relay). */
  attachAs: string | null = null;
  readonly detaches: string[] = [];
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

  /** The open port on which an instance is attached. */
  portOf(handle: string): FakePort | undefined {
    return this.ports.find((p) => !p.closed && p.connections.has(handle));
  }

  /** The relay processes running: ports the browser has not closed. */
  get relaysRunning(): number {
    return this.ports.filter((p) => !p.closed).length;
  }
}
