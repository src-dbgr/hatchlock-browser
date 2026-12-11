/**
 * One native messaging port to the relay `hatchlock-bridge` (API.md "The relay"). Every message the extension
 * sends gets exactly one answer, in order, from the relay itself (before an attach) or from the app (after it);
 * the only unsolicited message is `detached`. Each port is attached to at most one instance, so the extension
 * opens one port per instance (multi-instance, concept 3.3).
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
  constructor(readonly code: string, readonly attemptsLeft?: number) {
    super(code);
    this.name = 'BridgeFailure';
  }
}

/** Local codes (never sent by the app). */
export const NO_HOST = 'NO_HOST';
export const HOST_EXITED = 'HOST_EXITED';
export const TIMEOUT = 'TIMEOUT';
export const DETACHED = 'DETACHED';
export const PROTOCOL = 'PROTOCOL';
export const ROGUE = 'ROGUE';
export const CLOSED = 'CLOSED';

/** The browser's reasons for a host that is not registered or not allowed for this extension. */
const NO_HOST_PATTERNS = [/not found/i, /no such native application/i, /forbidden/i, /not allowed/i];

export function failureOfDisconnect(error: string | null): string {
  if (error !== null && NO_HOST_PATTERNS.some((p) => p.test(error))) {
    return NO_HOST;
  }
  return HOST_EXITED;
}

interface Pending {
  resolve(message: Message): void;
  reject(failure: BridgeFailure): void;
  timer: ReturnType<typeof setTimeout>;
}

export function isObject(value: unknown): value is Message {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export class RelayPort {
  private readonly port: NativePort;
  private readonly pending: Pending[] = [];
  private closedWith: string | null = null;
  private answered = false;
  private readonly closeListeners: ((code: string) => void)[] = [];

  constructor(connect: ConnectNative, private readonly timeoutMs: number) {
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

  /** Sends one message and resolves with its answer; rejects with a BridgeFailure when the port ends first. */
  request(message: Message): Promise<Message> {
    if (this.closedWith !== null) {
      return Promise.reject(new BridgeFailure(this.closedWith));
    }
    return new Promise<Message>((resolve, reject) => {
      const timer = setTimeout(() => this.end(TIMEOUT, true), this.timeoutMs);
      this.pending.push({ resolve, reject, timer });
      try {
        this.port.send(message);
      } catch {
        this.end(CLOSED, true);
      }
    });
  }

  close(): void {
    this.end(CLOSED, true);
  }

  private receive(message: unknown): void {
    if (this.closedWith !== null) {
      return;
    }
    this.answered = true;
    if (isObject(message) && message.type === 'detached') {
      this.end(DETACHED, true);
      return;
    }
    const next = this.pending.shift();
    if (next === undefined || !isObject(message)) {
      this.end(PROTOCOL, true); // an answer nobody asked for: the other side is not following the protocol
      return;
    }
    clearTimeout(next.timer);
    next.resolve(message);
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
    for (const waiting of this.pending.splice(0)) {
      clearTimeout(waiting.timer);
      waiting.reject(new BridgeFailure(code));
    }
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
    throw new BridgeFailure(code, typeof left === 'number' ? left : undefined);
  }
}
