/**
 * The extension's side of the bridge to every running Hatchlock instance (concept 3.3, 4; API.md "The relay",
 * "Browser bridge"). One native port, so one relay process, for the whole browser profile: it asks the relay for
 * `status` and `open`, and every instance gets a channel on it, attached to it, with one session on it. The pairing
 * runs on the channel of the first unlocked instance and becomes that instance's session once paired.
 *
 * Nothing secret is logged or stored here: K_p is imported as a non-extractable key at once and its bytes wiped;
 * a secret answer is handed to the caller, which wipes it after the fill.
 */

import {
  HEALTH_FLAGS, type CandidateView, type CopyWhat, type GenerateOptions, type HealthFlag, type ItemKind,
  type ItemView, type PageInfo, type ProposalView, type VaultView,
} from '../shared/messages';
import { lookalikeOf } from '../shared/origin';
import { fromBase64, importPairingKey } from './crypto';
import type { PairingStore } from './pairing-store';
import {
  BridgeFailure, PROTOCOL, RelayPort, throwIfError, type ConnectNative, type InstancePort, type Message,
} from './relay';
import { INSTANCE_HANDLE, PAIRING_ID, Session, type SealedAnswer } from './session';

export type InstanceState = 'LOCKED' | 'UNLOCKED' | 'UNAVAILABLE';

export interface InstanceStatus {
  readonly instance: string;
  readonly state: InstanceState;
}

export type Status =
  | { readonly state: 'NOT_RUNNING' }
  | { readonly state: 'RUNNING'; readonly instances: readonly InstanceStatus[] };

/** The outcome of opening a session with one unlocked instance. */
export interface Connection {
  readonly instance: string;
  readonly session: Session | null;
  /** UNPAIRED, NO_ACCESS, LOCKED, ROGUE, … when there is no session. */
  readonly failure: string | null;
}

export interface PendingPairing {
  readonly expires: string;
  attemptsLeft: number;
}

export interface BridgeOptions {
  readonly connect: ConnectNative;
  /** The canonical caller O of this extension: `chromium:<id>` or `gecko:<id>`. */
  readonly caller: string;
  readonly store: PairingStore;
  readonly timeoutMs?: number;
}

const STATES = new Set<string>(['LOCKED', 'UNLOCKED', 'UNAVAILABLE']);
const REF = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_CANDIDATES = 50;
/** Long enough for the relay's start (a JVM) and its status round over every instance. */
const DEFAULT_TIMEOUT_MS = 15_000;

interface Link {
  readonly port: InstancePort;
  session: Session | null;
}

function text(value: unknown, max: number): string | null {
  return typeof value === 'string' && value.length <= max ? value : null;
}

/**
 * The optional `health` of a candidate: the app's flags, at most one of each. A value that is not an array of at most
 * four distinct strings is ignored (no flags), never a protocol failure: a badge is advice, not part of a fill. An
 * unknown flag (of a later app) is dropped; the result is in the order of {@link HEALTH_FLAGS}. None for a re-prompt
 * login, whatever the answer says (the app never sends them there).
 */
export function parseHealth(value: unknown, reprompt: boolean): readonly HealthFlag[] {
  if (value === undefined || reprompt || !Array.isArray(value) || value.length > HEALTH_FLAGS.length
    || value.some((f) => typeof f !== 'string') || new Set(value).size !== value.length) {
    return [];
  }
  return HEALTH_FLAGS.filter((f) => (value as string[]).includes(f));
}

/**
 * Checks a `candidates` answer for the page with host `pageHost`; anything malformed is a protocol failure, except
 * the optional `lookalike`, which is dropped if malformed and taken only from an answer without candidates, and the
 * optional `health` of a candidate ({@link parseHealth}).
 */
export function parseCandidates(instance: string, message: Message, pageHost: string): VaultView {
  const vault = text(message.vault, 200);
  const list = message.candidates;
  if (message.type !== 'candidates' || vault === null || !Array.isArray(list) || list.length > MAX_CANDIDATES) {
    throw new BridgeFailure(PROTOCOL);
  }
  const candidates: CandidateView[] = list.map((item: unknown) => {
    if (typeof item !== 'object' || item === null) {
      throw new BridgeFailure(PROTOCOL);
    }
    const c = item as Record<string, unknown>;
    const ref = text(c.ref, 64);
    const title = text(c.title, 1000);
    const username = text(c.username, 1000);
    const matchedHost = text(c.matchedHost, 253);
    if (ref === null || !REF.test(ref) || title === null || username === null || matchedHost === null
      || (c.match !== 'exact' && c.match !== 'site' && c.match !== 'picked') || typeof c.reprompt !== 'boolean'
      || typeof c.hasTotp !== 'boolean') {
      throw new BridgeFailure(PROTOCOL);
    }
    if (c.match === 'picked' && matchedHost !== pageHost) {
      throw new BridgeFailure(PROTOCOL); // the app lists a chosen login only for the page it was chosen for
    }
    return { instance, ref, title, username, matchedHost, match: c.match, reprompt: c.reprompt, hasTotp: c.hasTotp,
      health: parseHealth(c.health, c.reprompt) };
  });
  const lookalike = candidates.length === 0 ? lookalikeOf(message.lookalike, pageHost) : null;
  return { instance, vault, candidates, truncated: message.truncated === true, lookalike,
    ...(message.healthUnavailable === true ? { healthUnavailable: true } : {}) };
}

const TOKEN = /^[A-Za-z0-9_-]{22}$/;

/** The most cards, and the most identities, one `items` answer may list. */
export const MAX_ITEMS = 10;

/** The parts of a card a page's form may ask for (API.md "Cards and identities"): autocomplete tokens. */
export const CARD_PARTS: readonly string[] = ['cc-name', 'cc-given-name', 'cc-family-name', 'cc-number', 'cc-exp',
  'cc-exp-month', 'cc-exp-year', 'cc-csc', 'cc-type'];

/** The parts of an identity a page's form may ask for. */
export const IDENTITY_PARTS: readonly string[] = ['name', 'given-name', 'family-name', 'email', 'tel',
  'organization', 'street-address', 'address-line1', 'address-line2', 'address-line3', 'address-level2',
  'address-level1', 'postal-code', 'country-name', 'bday', 'bday-day', 'bday-month', 'bday-year'];

/** The cards and identities of an `items` answer. */
export interface ItemsView {
  readonly cards: readonly ItemView[];
  readonly identities: readonly ItemView[];
  readonly truncated: boolean;
}

/**
 * Checks an `items` answer strictly: only the kinds asked for, at most ten of each, each item exactly its keys (a
 * card `ref`, `title`, `reprompt` and optionally `brand` and `last4`; an identity `ref`, `title`, `reprompt`). Anything
 * else, a field value of the entry above all, is a protocol failure.
 */
export function parseItems(instance: string, message: Message, kinds: readonly ItemKind[]): ItemsView {
  const keys = Object.keys(message);
  const allowed = new Set(['type', 'vault', ...kinds.map((k) => (k === 'card' ? 'cards' : 'identities')),
    ...kinds.map((k) => (k === 'card' ? 'cardsTruncated' : 'identitiesTruncated'))]);
  if (message.type !== 'items' || text(message.vault, 200) === null || keys.some((k) => !allowed.has(k))
    || ['cardsTruncated', 'identitiesTruncated'].some((k) => message[k] !== undefined && message[k] !== true)) {
    throw new BridgeFailure(PROTOCOL);
  }
  const list = (kind: ItemKind): ItemView[] => {
    const value = message[kind === 'card' ? 'cards' : 'identities'];
    if (!kinds.includes(kind)) {
      return [];
    }
    if (!Array.isArray(value) || value.length > MAX_ITEMS) {
      throw new BridgeFailure(PROTOCOL);
    }
    return value.map((item: unknown): ItemView => {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) {
        throw new BridgeFailure(PROTOCOL);
      }
      const i = item as Record<string, unknown>;
      const own = Object.keys(i);
      const optional = kind === 'card' ? ['brand', 'last4'] : [];
      const ref = text(i.ref, 64);
      const title = text(i.title, 1000);
      const brand = i.brand === undefined ? '' : text(i.brand, 40);
      const last4 = i.last4 === undefined ? '' : text(i.last4, 4);
      if (own.some((k) => !['ref', 'title', 'reprompt', ...optional].includes(k)) || ref === null || !REF.test(ref)
        || title === null || typeof i.reprompt !== 'boolean' || brand === null || last4 === null
        || (last4 !== '' && !/^[0-9]{4}$/.test(last4))) {
        throw new BridgeFailure(PROTOCOL);
      }
      return { instance, ref, kind, title, brand, last4, reprompt: i.reprompt };
    });
  };
  const cards = list('card');
  const identities = list('identity');
  const refs = [...cards, ...identities].map((i) => i.ref);
  if (new Set(refs).size !== refs.length) {
    throw new BridgeFailure(PROTOCOL); // a ref names one item
  }
  return { cards, identities, truncated: message.cardsTruncated === true || message.identitiesTruncated === true };
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

/**
 * The parts of a `values` frame's value: each a 4-byte big-endian length and the part's name (ASCII), a 4-byte
 * length and its value (UTF-8). Only parts that were asked for, each once; anything else (a part not asked for, a
 * length past the end, invalid UTF-8) is null. The caller wipes the bytes.
 */
export function parseParts(value: Uint8Array, asked: readonly string[]): Map<string, string> | null {
  const out = new Map<string, string>();
  const length = (at: number): number => (at + 4 > value.length ? -1
    : (((value[at] ?? 0) << 24) >>> 0) + ((value[at + 1] ?? 0) << 16) + ((value[at + 2] ?? 0) << 8) + (value[at + 3] ?? 0));
  let at = 0;
  while (at < value.length) {
    const nameLength = length(at);
    if (nameLength < 1 || nameLength > 32 || at + 4 + nameLength > value.length) {
      return null;
    }
    let name = '';
    for (let i = at + 4; i < at + 4 + nameLength; i++) {
      name += String.fromCharCode(value[i] ?? 0);
    }
    at += 4 + nameLength;
    const valueLength = length(at);
    if (valueLength < 0 || at + 4 + valueLength > value.length || !asked.includes(name) || out.has(name)) {
      return null;
    }
    try {
      out.set(name, utf8.decode(value.subarray(at + 4, at + 4 + valueLength)));
    } catch {
      return null;
    }
    at += 4 + valueLength;
  }
  return out;
}

/** What the app says it copied: `what`, and for a code its period and the seconds left; never a value. */
export interface Copied {
  readonly what: CopyWhat;
  readonly period?: number;
  readonly remaining?: number;
}

/** The longest TOTP period the extension accepts in a `copied` answer (seconds). */
const MAX_PERIOD = 3600;

/**
 * Checks the app's `copied` answer strictly: exactly `type` and the `what` that was asked for, and for a code a whole
 * `period` and `remaining` (1 to `period`). Anything else, a value above all, is a protocol failure.
 */
export function parseCopied(message: Message, what: CopyWhat): Copied {
  const keys = Object.keys(message).sort().join(',');
  if (message.type !== 'copied' || message.what !== what) {
    throw new BridgeFailure(PROTOCOL);
  }
  if (what !== 'totp') {
    if (keys !== 'type,what') {
      throw new BridgeFailure(PROTOCOL);
    }
    return { what };
  }
  const { period, remaining } = message;
  if (keys !== 'period,remaining,type,what' || !Number.isInteger(period) || !Number.isInteger(remaining)
    || (period as number) < 1 || (period as number) > MAX_PERIOD || (remaining as number) < 1
    || (remaining as number) > (period as number)) {
    throw new BridgeFailure(PROTOCOL);
  }
  return { what, period: period as number, remaining: remaining as number };
}

/** Checks a `proposal` answer for the request of `kind` on the page `pageHost`; anything malformed is PROTOCOL. */
export function parseProposal(instance: string, message: Message, kind: 'save' | 'generate',
  pageHost: string): ProposalView {
  const token = text(message.token, 22);
  const title = text(message.title, 1000);
  const username = text(message.username, 256);
  const host = text(message.host, 253);
  if (message.type !== 'proposal' || token === null || !TOKEN.test(token) || message.kind !== kind
    || (message.action !== 'create' && message.action !== 'update') || title === null || username === null
    || host !== pageHost) {
    throw new BridgeFailure(PROTOCOL);
  }
  let lookalike: string | null = null;
  const l = message.lookalike;
  if (l !== undefined) {
    const site = typeof l === 'object' && l !== null ? text((l as Record<string, unknown>).host, 253) : null;
    if (site === null || (l as Record<string, unknown>).kind !== 'weak') {
      throw new BridgeFailure(PROTOCOL);
    }
    lookalike = site;
  }
  return { instance, token, kind, action: message.action, title, username, host, lookalike };
}

/** What the app did with a save; an unchanged password is answered `updated` (the app shows it as unchanged). */
export type SaveResult = 'created' | 'updated';

export class Bridge {
  private relay: RelayPort | null = null;
  private readonly links = new Map<string, Link>();
  private readonly connecting = new Map<string, Promise<Connection>>();
  /** The `connectAll` calls under way; a pairing waits for them before it takes an instance's channel. */
  private readonly connectingAll = new Set<Promise<unknown>>();
  private pairingLink: { readonly instance: string; readonly port: InstancePort; pending: PendingPairing } | null = null;
  /**
   * The instance a pairing has taken, from the start of `pairBegin` until its session is opening (registered in
   * `connecting`) or the pairing ends: sessions keep off its channel meanwhile.
   */
  private pairingInstance: string | null = null;
  private readonly timeoutMs: number;
  /** How many native ports (relay processes) this bridge has opened, for the tests and the cost note. */
  relayStarts = 0;

  constructor(private readonly options: BridgeOptions) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** The one native port; a new one (a new relay) only after the last one ended. */
  private port(): RelayPort {
    if (this.relay === null || this.relay.closed) {
      this.relay = new RelayPort(this.options.connect, this.timeoutMs);
      this.relayStarts++;
    }
    return this.relay;
  }

  /** The relay's `status`: NOT_RUNNING, or every live instance with its state. */
  async status(): Promise<Status> {
    const answer = await this.port().request({ type: 'status' });
    throwIfError(answer);
    if (answer.type !== 'status') {
      throw new BridgeFailure(PROTOCOL);
    }
    if (answer.state === 'NOT_RUNNING') {
      this.closeLinks(new Set());
      return { state: 'NOT_RUNNING' };
    }
    if (answer.state !== 'RUNNING' || !Array.isArray(answer.instances)) {
      throw new BridgeFailure(PROTOCOL);
    }
    const instances = answer.instances.map((item: unknown): InstanceStatus => {
      const i = (typeof item === 'object' && item !== null ? item : {}) as Record<string, unknown>;
      if (typeof i.instance !== 'string' || !INSTANCE_HANDLE.test(i.instance) || typeof i.state !== 'string'
        || !STATES.has(i.state)) {
        throw new BridgeFailure(PROTOCOL);
      }
      return { instance: i.instance, state: i.state as InstanceState };
    });
    // channels of instances that are gone or locked end; their sessions are over anyway
    this.closeLinks(new Set(instances.filter((i) => i.state === 'UNLOCKED').map((i) => i.instance)));
    return { state: 'RUNNING', instances };
  }

  /** *Start Hatchlock*: the relay starts the installed app, detached, if none runs (one start per 10 s). */
  async start(): Promise<void> {
    const answer = await this.port().request({ type: 'open' });
    throwIfError(answer);
    if (answer.type !== 'ok') {
      throw new BridgeFailure(PROTOCOL);
    }
  }

  /**
   * *Open Hatchlock*: asks a running instance to bring its UI to the front (the app opens its own address; one
   * request per 10 s), on that instance's channel if it has one, else on one attached for it. Without a running
   * instance it starts the app instead.
   */
  async openApp(): Promise<'opened' | 'started'> {
    const status = await this.status();
    if (status.state === 'NOT_RUNNING' || status.instances.length === 0) {
      await this.start();
      return 'started';
    }
    const target = status.instances.find((i) => i.state === 'LOCKED') ?? status.instances[0];
    if (target === undefined) {
      throw new BridgeFailure(PROTOCOL);
    }
    const existing = this.port().channel(target.instance);
    const port = existing ?? await this.attach(target.instance);
    try {
      const answer = await port.request({ type: 'open' });
      throwIfError(answer);
      if (answer.type !== 'ok') {
        throw new BridgeFailure(PROTOCOL);
      }
      return 'opened';
    } finally {
      // a channel attached only for this request ends, unless a session or a pairing took it up meanwhile
      if (existing === undefined && !this.owns(port)) {
        port.close();
      }
    }
  }

  /** Whether a session link or the pending pairing uses this channel. */
  private owns(port: InstancePort): boolean {
    return [...this.links.values()].some((l) => l.port === port) || this.pairingLink?.port === port;
  }

  /** A new channel, attached to one instance. */
  private attach(instance: string): Promise<InstancePort> {
    return this.port().attach(instance);
  }

  /**
   * Opens (or keeps) a session with every unlocked instance. Calls that overlap share the attach of an instance,
   * and the instance of a pending pairing is left to the pairing.
   */
  connectAll(status: Status): Promise<Connection[]> {
    const all = this.connectAllNow(status);
    this.connectingAll.add(all);
    void all.finally(() => this.connectingAll.delete(all)).catch(() => undefined);
    return all;
  }

  private async connectAllNow(status: Status): Promise<Connection[]> {
    if (status.state !== 'RUNNING') {
      return [];
    }
    const pairing = await this.options.store.load();
    const unlocked = status.instances.filter((i) => i.state === 'UNLOCKED');
    return Promise.all(unlocked.map(({ instance }): Promise<Connection> => {
      const existing = this.links.get(instance);
      if (existing?.session?.alive === true) {
        return Promise.resolve({ instance, session: existing.session, failure: null });
      }
      if (pairing === null) {
        return Promise.resolve({ instance, session: null, failure: 'UNPAIRED' });
      }
      if (this.reservedForPairing(instance)) {
        return Promise.resolve({ instance, session: null, failure: 'PAIRING_BUSY' });
      }
      const running = this.connecting.get(instance);
      if (running !== undefined) {
        return running;
      }
      const opening = this.connect(instance, pairing.key, pairing.pairingId)
        .finally(() => this.connecting.delete(instance));
      this.connecting.set(instance, opening);
      return opening;
    }));
  }

  private reservedForPairing(instance: string): boolean {
    if (this.pairingLink !== null && this.pairingLink.port.closed) {
      this.pairingLink = null;
      this.pairingInstance = null;
    }
    return this.pairingInstance === instance;
  }

  private async connect(instance: string, key: CryptoKey, pairingId: string): Promise<Connection> {
    this.dropLink(instance);
    try {
      // a channel nobody owns (the one *Open Hatchlock* attached for a moment) is taken up, not attached twice;
      // one that a session or the pairing owns never is
      const existing = this.port().channel(instance);
      const port = existing !== undefined && !this.owns(existing) ? existing : await this.attach(instance);
      const link: Link = { port, session: null };
      this.links.set(instance, link);
      port.onClose(() => {
        if (this.links.get(instance) === link) {
          this.links.delete(instance);
        }
      });
      link.session = await Session.open(port, key, pairingId, instance, this.options.caller);
      return { instance, session: link.session, failure: null };
    } catch (e) {
      this.dropLink(instance);
      return { instance, session: null, failure: e instanceof BridgeFailure ? e.code : PROTOCOL };
    }
  }

  /** Whether this browser profile holds a pairing. */
  async paired(): Promise<boolean> {
    return (await this.options.store.load()) !== null;
  }

  /** The open session with one instance. */
  session(instance: string): Session | null {
    const session = this.links.get(instance)?.session ?? null;
    return session?.alive === true ? session : null;
  }

  /** The candidates of one origin from one instance (`candidates`, sealed). */
  async candidates(session: Session, page: PageInfo): Promise<VaultView> {
    const answer = await session.request({ type: 'candidates', scheme: page.scheme, host: page.host, port: page.port });
    const message = json(session, answer);
    throwIfError(message);
    try {
      return parseCandidates(session.instance, message, page.host);
    } catch (e) {
      session.end(); // a malformed answer: the other side does not follow the protocol
      throw e;
    }
  }

  /**
   * One secret value (`secret`, sealed). Resolves with the sealed answer of kind `secret`; the caller must call
   * `wipe()` as soon as it has used the value.
   */
  async secret(session: Session, ref: string, page: PageInfo,
    what: 'password' | 'username' | 'totp'): Promise<Extract<SealedAnswer, { kind: 'secret' }>> {
    const answer = await session.request({ type: 'secret', ref, scheme: page.scheme, host: page.host, port: page.port,
      what });
    if (answer.kind === 'json') {
      throwIfError(answer.message);
      session.end(); // a JSON answer that is not an error where a secret frame belongs
      throw new BridgeFailure(PROTOCOL);
    }
    if (answer.secret.what !== what) {
      answer.wipe();
      session.end();
      throw new BridgeFailure(PROTOCOL);
    }
    return answer;
  }

  /**
   * `copy`: the app copies the username, the password or the current code to the system clipboard and clears it
   * after 20 s; the value never crosses the bridge and never passes through the extension. Resolves with what the app says
   * it copied (for a code, its period and the seconds left).
   */
  async copy(session: Session, ref: string, page: PageInfo, what: CopyWhat, confirmed = false): Promise<Copied> {
    // `confirmed` only for the confirmed copy of a `site` match: the app refuses that copy without it
    const answer = await session.request({ type: 'copy', ref, scheme: page.scheme, host: page.host,
      port: page.port, what, ...(confirmed ? { confirmed: true } : {}) });
    const message = json(session, answer);
    throwIfError(message);
    try {
      return parseCopied(message, what);
    } catch (e) {
      session.end(); // a malformed answer: the other side does not follow the protocol
      throw e;
    }
  }

  // ------------------------------------------------------------------ writes (concept 9)

  /**
   * `save` (a request frame): the username in the head, the password as bytes, wiped here once sealed. Resolves
   * with the app's proposal; nothing is written yet.
   */
  async save(session: Session, page: PageInfo, username: string, password: Uint8Array): Promise<ProposalView> {
    const answer = await session.requestWithValue({ type: 'save', scheme: page.scheme, host: page.host,
      port: page.port, username }, password);
    return this.proposal(session, answer, 'save', page);
  }

  /** `generate`: the app's proposal for a new password on this page (the defaults of the app without options). */
  async generate(session: Session, page: PageInfo, username: string,
    options: GenerateOptions): Promise<ProposalView> {
    const extra = options.mode === 'words' ? { words: options.words }
      : { length: options.length, classes: options.classes };
    const answer = await session.request({ type: 'generate', scheme: page.scheme, host: page.host, port: page.port,
      username, ...extra });
    return this.proposal(session, answer, 'generate', page);
  }

  private proposal(session: Session, answer: SealedAnswer, kind: 'save' | 'generate',
    page: PageInfo): ProposalView {
    const message = json(session, answer);
    throwIfError(message);
    try {
      return parseProposal(session.instance, message, kind, page.host);
    } catch (e) {
      session.end();
      throw e;
    }
  }

  /** `write.confirm` of a save: what the app did. */
  async confirmSave(session: Session, page: PageInfo, token: string): Promise<SaveResult> {
    const message = json(session, await session.request({ type: 'write.confirm', token, scheme: page.scheme,
      host: page.host, port: page.port }));
    throwIfError(message);
    const action = message.action;
    if (message.type !== 'saved' || (action !== 'created' && action !== 'updated')) {
      session.end();
      throw new BridgeFailure(PROTOCOL);
    }
    return action;
  }

  /**
   * `write.confirm` of a generate: the app has written the login and answers its new password as a secret frame;
   * the caller must call `wipe()` as soon as it has filled it.
   */
  async confirmGenerate(session: Session, page: PageInfo,
    token: string): Promise<Extract<SealedAnswer, { kind: 'secret' }>> {
    const answer = await session.request({ type: 'write.confirm', token, scheme: page.scheme, host: page.host,
      port: page.port });
    if (answer.kind === 'json') {
      throwIfError(answer.message);
      session.end();
      throw new BridgeFailure(PROTOCOL);
    }
    if (answer.secret.what !== 'password') {
      answer.wipe();
      session.end();
      throw new BridgeFailure(PROTOCOL);
    }
    return answer;
  }

  // ------------------------------------------------------------------ "Search in Hatchlock" (concept 5.6)

  /**
   * `pick`: the app shows a picker for this page; only the origin goes, never a query. Resolves when the picker is
   * open (`pick.pending`); the login the user chooses there comes with the next `candidates` of this page.
   */
  async pick(session: Session, page: PageInfo): Promise<void> {
    const message = json(session, await session.request({ type: 'pick', scheme: page.scheme, host: page.host,
      port: page.port }));
    throwIfError(message);
    if (message.type !== 'pick.pending' || text(message.expires, 40) === null) {
      session.end();
      throw new BridgeFailure(PROTOCOL);
    }
  }

  /**
   * `items`: the cards or identities (or both) for this page's payment or address form, display data only (API.md
   * "Cards and identities"). Only the kinds the page has fields for are asked for; a lookup of the app's budget.
   */
  async items(session: Session, page: PageInfo, kinds: readonly ItemKind[]): Promise<ItemsView> {
    const message = json(session, await session.request({ type: 'items', scheme: page.scheme, host: page.host,
      port: page.port, kinds: [...kinds] }));
    throwIfError(message);
    try {
      return parseItems(session.instance, message, kinds);
    } catch (e) {
      session.end(); // a malformed answer: the other side does not follow the protocol
      throw e;
    }
  }

  /**
   * `values`: the values of exactly the parts asked for of one card or identity (a secret frame whose `what` is the
   * kind). The strings are the page's to write; the frame's bytes are wiped here.
   */
  async values(session: Session, ref: string, page: PageInfo, kind: ItemKind,
    parts: readonly string[]): Promise<Map<string, string>> {
    const answer = await session.request({ type: 'values', ref, scheme: page.scheme, host: page.host,
      port: page.port, parts: [...parts] });
    if (answer.kind === 'json') {
      throwIfError(answer.message);
      session.end(); // a JSON answer that is not an error where a secret frame belongs
      throw new BridgeFailure(PROTOCOL);
    }
    try {
      const values = answer.secret.what === kind ? parseParts(answer.secret.value, parts) : null;
      if (values === null) {
        session.end();
        throw new BridgeFailure(PROTOCOL);
      }
      return values;
    } finally {
      answer.wipe();
    }
  }

  /**
   * `health.show`: the app opens its window (as `open`, at most once per 10 s) with its password check at the login
   * of this ref. Only the ref and the page's origin go; the answer is a bare `ok`.
   */
  async showHealth(session: Session, ref: string, page: PageInfo): Promise<void> {
    const message = json(session, await session.request({ type: 'health.show', ref, scheme: page.scheme,
      host: page.host, port: page.port }));
    throwIfError(message);
    if (message.type !== 'ok') {
      session.end();
      throw new BridgeFailure(PROTOCOL);
    }
  }

  /** `write.cancel`: the app drops the proposal (and the password it held). */
  async cancelWrite(session: Session, token: string): Promise<void> {
    const message = json(session, await session.request({ type: 'write.cancel', token }));
    throwIfError(message);
  }

  // ------------------------------------------------------------------ pairing

  get pendingPairing(): PendingPairing | null {
    if (this.pairingLink !== null && this.pairingLink.port.closed) {
      this.pairingLink = null;
    }
    return this.pairingLink?.pending ?? null;
  }

  /**
   * `pair.begin` on a channel attached to the first unlocked instance; the app shows the code. A session with
   * that instance ends first: the channel is the pairing's until it is paired.
   */
  async pairBegin(status: Status, browser: string, label: string): Promise<PendingPairing> {
    if (status.state !== 'RUNNING') {
      throw new BridgeFailure('NOT_RUNNING');
    }
    const target = status.instances.find((i) => i.state === 'UNLOCKED');
    if (target === undefined) {
      throw new BridgeFailure('LOCKED');
    }
    this.cancelPairing();
    this.pairingInstance = target.instance; // at once: a view from now on keeps off this instance
    await Promise.allSettled([...this.connectingAll]); // sessions being opened finish first, then make way
    this.dropLink(target.instance);
    const port = this.port().channel(target.instance) ?? await this.attach(target.instance);
    try {
      const answer = await port.request({ type: 'pair.begin', browser, label });
      throwIfError(answer);
      const attempts = answer.attempts;
      if (answer.type !== 'pair.pending' || typeof answer.expires !== 'string' || typeof attempts !== 'number') {
        throw new BridgeFailure(PROTOCOL);
      }
      const pending = { expires: answer.expires, attemptsLeft: attempts };
      this.pairingLink = { instance: target.instance, port, pending };
      return pending;
    } catch (e) {
      port.close();
      this.pairingInstance = null;
      throw e;
    }
  }

  /**
   * `pair.confirm` on the connection that began the pairing. On `paired` the key is imported as a non-extractable
   * CryptoKey (its bytes wiped), stored, and the same connection opens the first session.
   */
  async pairConfirm(code: string): Promise<void> {
    const link = this.pairingLink;
    if (link === null || link.port.closed) {
      this.pairingLink = null;
      throw new BridgeFailure('NO_PENDING_PAIRING');
    }
    if (!/^\d{6}$/.test(code)) {
      throw new BridgeFailure('BAD_REQUEST');
    }
    let answer: Message;
    try {
      answer = await link.port.request({ type: 'pair.confirm', code });
      throwIfError(answer);
    } catch (e) {
      if (e instanceof BridgeFailure && e.code === 'WRONG_CODE' && e.attemptsLeft !== undefined) {
        link.pending.attemptsLeft = e.attemptsLeft;
      } else {
        this.cancelPairing();
      }
      throw e;
    }
    const pairingId = answer.pairingId;
    const raw = fromBase64(answer.key);
    delete answer.key; // drop the reference to the string that held K_p (a string cannot be wiped)
    if (answer.type !== 'paired' || typeof pairingId !== 'string' || !PAIRING_ID.test(pairingId) || raw === null
      || raw.length !== 32) {
      raw?.fill(0);
      this.cancelPairing();
      throw new BridgeFailure(PROTOCOL);
    }
    const key = await importPairingKey(raw); // wipes raw
    await this.options.store.save({ pairingId, key });
    this.pairingLink = null;
    if (this.links.get(link.instance)?.port !== link.port) {
      this.dropLink(link.instance);
    }
    const entry: Link = { port: link.port, session: null };
    this.links.set(link.instance, entry);
    link.port.onClose(() => {
      if (this.links.get(link.instance) === entry) {
        this.links.delete(link.instance);
      }
    });
    // the session opening is registered before the instance is released: a view in this round trip waits for it
    // instead of dropping the channel it is opened on
    const opening = (async (): Promise<Connection> => {
      try {
        entry.session = await Session.open(link.port, key, pairingId, link.instance, this.options.caller);
        return { instance: link.instance, session: entry.session, failure: null };
      } catch (e) {
        this.dropLink(link.instance); // paired; the next view opens a session
        return { instance: link.instance, session: null, failure: e instanceof BridgeFailure ? e.code : PROTOCOL };
      }
    })().finally(() => this.connecting.delete(link.instance));
    this.connecting.set(link.instance, opening);
    this.pairingInstance = null;
    await opening;
  }

  cancelPairing(): void {
    this.pairingLink?.port.close();
    this.pairingLink = null;
    this.pairingInstance = null;
  }

  // ------------------------------------------------------------------ disconnect

  /**
   * *Disconnect*: tells the app (`unpair` in a session, which deletes the pairing's file) and deletes the key here.
   * Resolves with whether the app confirmed it; the key is deleted either way.
   */
  async disconnect(): Promise<boolean> {
    let told = false;
    try {
      const status = await this.status();
      const connections = await this.connectAll(status);
      const open = connections.find((c) => c.session !== null)?.session ?? null;
      if (open !== null) {
        const answer = json(open, await open.request({ type: 'unpair' }));
        told = answer.type === 'ok';
      }
    } catch {
      told = false;
    }
    await this.forget();
    return told;
  }

  /** *Forget*: deletes the key here only (after UNPAIRED, which is never acted on by itself). */
  async forget(): Promise<void> {
    this.closeAll();
    await this.options.store.clear();
  }

  closeAll(): void {
    this.cancelPairing();
    this.closeLinks(new Set());
    this.relay?.close();
    this.relay = null;
  }

  private dropLink(instance: string): void {
    const link = this.links.get(instance);
    if (link !== undefined) {
      this.links.delete(instance);
      link.session?.end();
      link.port.close();
    }
  }

  private closeLinks(keep: ReadonlySet<string>): void {
    for (const instance of [...this.links.keys()]) {
      if (!keep.has(instance)) {
        this.dropLink(instance);
      }
    }
  }
}

/** The JSON of a sealed answer; a secret frame where none belongs ends the session (PROTOCOL). */
function json(session: Session, answer: SealedAnswer): Message {
  if (answer.kind !== 'json') {
    answer.wipe();
    session.end();
    throw new BridgeFailure(PROTOCOL);
  }
  return answer.message;
}
