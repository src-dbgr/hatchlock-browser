/**
 * The one native messaging port to the relay `hatchlock-bridge` (API.md "The relay", protocol 2). One relay process
 * serves the whole browser profile: its own requests (`status`, `open`, `attach`, `detach`) and every attached
 * instance, multiplexed by the instance handle. Its own requests carry `"proto":2` and are answered in order; an
 * instance message is `{"instance":"<I>","message":<m>}` in both directions, and every instance message gets exactly
 * one answer, in order, on that instance's channel. The only unsolicited message is `detached`, which ends one
 * channel. An answer without `"proto":2` (a relay of another protocol) ends the port with PROTO_MISMATCH. A request
 * of the relay's own that times out fails alone (TIMEOUT); one of an instance ends that instance's channel.
 */

/** What the extension needs of a native port; `main.ts` adapts `runtime.connectNative`. */
export interface NativePort {
  send(message: Record<string, unknown>): void;
  close(): void;
  onMessage(listener: (message: unknown) => void): void;
  /** Called once when the port ends; `error` is the browser's reason, if any. */
  onDisconnect(listener: (error: string | null) => void): void;
}

export type ConnectNative = () => NativePort;

export type Message = Record<string, unknown>;

/** A failure of the relay or of the port; `code` is a protocol error code or one of the local codes below. */
export class BridgeFailure extends Error {
  /** `site`: the saved domain a page imitates, for LOOKALIKE (a write refused on a strong lookalike). */
  constructor(readonly code: string, readonly attemptsLeft?: number, readonly site?: string) {
    super(code);
    this.name = 'BridgeFailure';
  }
}

/** Local codes (never sent by the app; PROTO_MISMATCH also comes from the relay). */
export const NO_HOST = 'NO_HOST';
export const HOST_EXITED = 'HOST_EXITED';
export const TIMEOUT = 'TIMEOUT';
export const DETACHED = 'DETACHED';
export const PROTOCOL = 'PROTOCOL';
export const ROGUE = 'ROGUE';
export const CLOSED = 'CLOSED';
/** The relay speaks another protocol version (an older or newer app or extension). */
export const PROTO_MISMATCH = 'PROTO_MISMATCH';

/** The browser's reasons for a host that is not registered or not allowed for this extension. */
const NO_HOST_PATTERNS = [/not found/i, /no such native application/i, /forbidden/i, /not allowed/i];

export function failureOfDisconnect(error: string | null): string {
  if (error !== null && NO_HOST_PATTERNS.some((p) => p.test(error))) {
    return NO_HOST;
  }
  return HOST_EXITED;
}

/** The version of the protocol between the extension and the relay; the relay's answers must name it. */
export const PROTO = 2;

interface Pending {
  resolve(message: Message): void;
  reject(failure: BridgeFailure): void;
  timer: ReturnType<typeof setTimeout>;
  /** Runs when the answer arrives, before any later message is handled (the channel of an `attached`). */
  accept?: (message: Message) => void;
  /** Runs instead when the answer arrives after its request timed out (it keeps its place in the order). */
  late?: (message: Message) => void;
  timedOut: boolean;
}

/** At most this many requests of the relay's own may wait for an answer after their timeout; one more ends the port. */
export const MAX_LATE = 8;

export function isObject(value: unknown): value is Message {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** What a session needs of its connection to one instance: a channel of the relay port. */
export interface InstancePort {
  readonly instance: string;
  readonly closed: boolean;
  /** Sends one message to the instance and resolves with its answer. */
  request(message: Message): Promise<Message>;
  /** Called once when the channel ends, with the reason. */
  onClose(listener: (code: string) => void): void;
  /** Ends the channel; the relay closes that instance's connection, so the app ends its session. */
  close(): void;
}

/**
 * The answers still owed, in order, with one timeout each. `onTimeout` decides: end the whole channel, or (for the
 * relay's own requests) fail that request alone while its place in the order stays, so its late answer is consumed
 * and never taken for the answer to a later request.
 */
class Queue {
  private readonly pending: Pending[] = [];

  constructor(private readonly timeoutMs: number, private readonly onTimeout: (late: number) => void,
    private readonly keepPlace: boolean) {
  }

  add(send: () => void, accept?: (message: Message) => void, late?: (message: Message) => void): Promise<Message> {
    return new Promise<Message>((resolve, reject) => {
      const entry: Pending = {
        resolve, reject, timedOut: false,
        timer: setTimeout(() => this.expire(entry), this.timeoutMs),
        ...(accept === undefined ? {} : { accept }), ...(late === undefined ? {} : { late }),
      };
      this.pending.push(entry);
      send();
    });
  }

  private expire(entry: Pending): void {
    if (this.keepPlace) {
      entry.timedOut = true;
      entry.reject(new BridgeFailure(TIMEOUT));
    }
    this.onTimeout(this.pending.filter((p) => p.timedOut).length);
  }

  /** The answer to the oldest request; false if none was owed. */
  answer(message: Message): boolean {
    const next = this.pending.shift();
    if (next === undefined) {
      return false;
    }
    clearTimeout(next.timer);
    if (next.timedOut) {
      next.late?.(message);
      return true;
    }
    next.accept?.(message);
    next.resolve(message);
    return true;
  }

  fail(code: string): void {
    for (const waiting of this.pending.splice(0)) {
      clearTimeout(waiting.timer);
      if (!waiting.timedOut) {
        waiting.reject(new BridgeFailure(code));
      }
    }
  }
}

export class RelayPort {
  private readonly port: NativePort;
  private readonly own: Queue;
  private readonly channels = new Map<string, Channel>();
  private readonly attaching = new Map<string, Promise<InstancePort>>();
  private closedWith: string | null = null;
  private answered = false;
  private readonly closeListeners: ((code: string) => void)[] = [];

  constructor(connect: ConnectNative, private readonly timeoutMs: number) {
    // a request of the relay's own that times out fails alone (a slow status must not end every session); only
    // a relay that leaves many unanswered ends the port
    this.own = new Queue(timeoutMs, (late) => {
      if (late > MAX_LATE) {
        this.end(TIMEOUT, true);
      }
    }, true);
    this.port = connect();
    this.port.onMessage((message) => this.receive(message));
    this.port.onDisconnect((error) => {
      // before any answer, the browser's reason tells a missing registration from a relay that exited
      this.end(this.answered ? CLOSED : failureOfDisconnect(error), false);
    });
  }

  get closed(): boolean {
    return this.closedWith !== null;
  }

  /** Called once when the port ends, with the reason. */
  onClose(listener: (code: string) => void): void {
    this.closeListeners.push(listener);
  }

  /** One request of the relay's own (`{"type":…}`, sent with `"proto":2`); resolves with its answer. */
  request(message: Message, accept?: (answer: Message) => void,
    late?: (answer: Message) => void): Promise<Message> {
    if (this.closedWith !== null) {
      return Promise.reject(new BridgeFailure(this.closedWith));
    }
    const { type, ...rest } = message;
    return this.own.add(() => this.post({ type, proto: PROTO, ...rest }), accept, late);
  }

  /** The open channel of one instance, if it is attached. */
  channel(instance: string): InstancePort | undefined {
    return this.channels.get(instance);
  }

  /**
   * Attaches one instance: the relay opens a connection to it, and this port a channel for it. Calls that overlap
   * get the one channel of the first.
   */
  attach(instance: string): Promise<InstancePort> {
    const running = this.attaching.get(instance);
    if (running !== undefined) {
      return running;
    }
    const attaching = this.attachNow(instance).finally(() => this.attaching.delete(instance));
    this.attaching.set(instance, attaching);
    return attaching;
  }

  private async attachNow(instance: string): Promise<InstancePort> {
    if (this.channels.has(instance)) {
      throw new BridgeFailure('ATTACHED');
    }
    const made: { channel: Channel | null } = { channel: null };
    const answer = await this.request({ type: 'attach', instance }, (m) => {
      // registered as the answer arrives: the instance's first message may follow at once
      if (m.type === 'attached' && m.instance === instance && !this.channels.has(instance)) {
        made.channel = new Channel(this, instance, this.timeoutMs);
        this.channels.set(instance, made.channel);
      } else {
        this.detachStray(m);
      }
    }, (m) => this.detachStray(m)); // attached after the attach timed out: nobody uses it
    throwIfError(answer);
    if (made.channel === null) {
      throw new BridgeFailure(PROTOCOL);
    }
    return made.channel;
  }

  close(): void {
    this.end(CLOSED, true);
  }

  /** An `attached` nobody waits for (late, or for another instance than asked): the relay is told to detach it. */
  private detachStray(m: Message): void {
    if (m.type === 'attached' && typeof m.instance === 'string' && /^[0-9a-f]{16}$/.test(m.instance)
      && !this.channels.has(m.instance)) {
      this.request({ type: 'detach', instance: m.instance }).catch(() => undefined);
    }
  }

  /** A channel sends one instance message. */
  sendTo(instance: string, message: Message): void {
    this.post({ instance, message });
  }

  /** A channel ended: it leaves the port, and unless the relay ended it, the relay is told to detach. */
  ended(channel: Channel, tellRelay: boolean): void {
    if (this.channels.get(channel.instance) === channel) {
      this.channels.delete(channel.instance);
    }
    if (tellRelay && this.closedWith === null) {
      this.request({ type: 'detach', instance: channel.instance }).catch(() => undefined);
    }
  }

  private post(message: Message): void {
    try {
      this.port.send(message);
    } catch {
      this.end(CLOSED, true);
    }
  }

  private receive(message: unknown): void {
    if (this.closedWith !== null) {
      return;
    }
    this.answered = true;
    if (!isObject(message)) {
      this.end(PROTOCOL, true);
      return;
    }
    const keys = Object.keys(message);
    if (keys.length === 2 && 'instance' in message && 'message' in message) {
      // an instance message goes to the channel it names, or nowhere: one that ended may still have answers in
      // flight, and a channel only ever gets messages of its own instance
      const channel = typeof message.instance === 'string' ? this.channels.get(message.instance) : undefined;
      channel?.receive(message.message);
      return;
    }
    if (message.proto !== PROTO) {
      this.end(PROTO_MISMATCH, true); // a relay of another protocol: nothing it says can be read
      return;
    }
    if (message.type === 'detached') {
      const channel = typeof message.instance === 'string' ? this.channels.get(message.instance) : undefined;
      channel?.end(DETACHED, false);
      return;
    }
    if (!this.own.answer(message)) {
      this.end(PROTOCOL, true); // an answer nobody asked for: the other side is not following the protocol
    }
  }

  private end(code: string, disconnect: boolean): void {
    if (this.closedWith !== null) {
      return;
    }
    this.closedWith = code;
    if (disconnect) {
      try {
        this.port.close();
      } catch {
        // gone already
      }
    }
    this.own.fail(code);
    for (const channel of [...this.channels.values()]) {
      channel.end(code, false);
    }
    for (const listener of this.closeListeners) {
      listener(code);
    }
  }
}

/** One attached instance on the relay port. */
class Channel implements InstancePort {
  private readonly queue: Queue;
  private closedWith: string | null = null;
  private readonly closeListeners: ((code: string) => void)[] = [];

  constructor(private readonly relay: RelayPort, readonly instance: string, timeoutMs: number) {
    this.queue = new Queue(timeoutMs, () => this.end(TIMEOUT, true), false);
  }

  get closed(): boolean {
    return this.closedWith !== null || this.relay.closed;
  }

  onClose(listener: (code: string) => void): void {
    this.closeListeners.push(listener);
  }

  request(message: Message): Promise<Message> {
    if (this.closedWith !== null) {
      return Promise.reject(new BridgeFailure(this.closedWith));
    }
    return this.queue.add(() => this.relay.sendTo(this.instance, message));
  }

  close(): void {
    this.end(CLOSED, true);
  }

  receive(message: unknown): void {
    if (this.closedWith !== null) {
      return;
    }
    if (!isObject(message) || !this.queue.answer(message)) {
      this.end(PROTOCOL, true);
    }
  }

  end(code: string, tellRelay: boolean): void {
    if (this.closedWith !== null) {
      return;
    }
    this.closedWith = code;
    this.relay.ended(this, tellRelay);
    this.queue.fail(code);
    for (const listener of this.closeListeners) {
      listener(code);
    }
  }
}

/** The error code of a clear `{"type":"error","error":"<CODE>"}`, else null. */
export function errorCode(message: Message): string | null {
  if (message.type !== 'error') {
    return null;
  }
  return typeof message.error === 'string' && /^[A-Z_]{2,32}$/.test(message.error) ? message.error : PROTOCOL;
}

/** Throws the error of an error answer. */
export function throwIfError(message: Message): void {
  const code = errorCode(message);
  if (code !== null) {
    const left = message.attemptsLeft;
    const host = message.host;
    const site = code === 'LOOKALIKE' && typeof host === 'string' && /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)
      && host.length <= 253 ? host : undefined;
    throw new BridgeFailure(code, typeof left === 'number' ? left : undefined, site);
  }
}
