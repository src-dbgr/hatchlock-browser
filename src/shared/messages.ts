/**
 * The messages between the popup and the background. The popup is an extension page; the background accepts
 * these only from it, and `disconnect` from the options page (never from a web page or another extension, see
 * background/wiring.ts). Nothing here ever carries a password or a code:
 * the background is the only part of the extension that sees a secret (concept 7.1).
 */

export interface PageInfo {
  /** As `URL.origin` serialises it, e.g. `https://example.com`. */
  readonly origin: string;
  readonly scheme: 'http' | 'https';
  /** ASCII (A-labels), as the browser's URL parser produces it. */
  readonly host: string;
  readonly port: number;
}

export interface CandidateView {
  readonly instance: string;
  readonly ref: string;
  readonly title: string;
  readonly username: string;
  readonly matchedHost: string;
  readonly match: 'exact' | 'site';
  readonly reprompt: boolean;
  readonly hasTotp: boolean;
}

export interface VaultView {
  readonly instance: string;
  readonly vault: string;
  readonly candidates: readonly CandidateView[];
  readonly truncated: boolean;
  /**
   * Only without candidates: the registrable domain (ASCII) of a saved login that the page resembles without
   * being it, and how strongly (concept 6.4). A warning or a notice, never something to fill.
   */
  readonly lookalike: LookalikeView | null;
}

export interface LookalikeView {
  readonly host: string;
  /** strong: a phishing warning; weak: may be a sister site (another suffix, a hyphen part, one edit). */
  readonly kind: 'strong' | 'weak';
}

/** Why the page gets no candidates. */
export type PageProblem = 'unsupported' | 'origin-mismatch';

export type View =
  | { readonly kind: 'no-host' }
  | { readonly kind: 'host-failed' }
  | { readonly kind: 'not-running' }
  | { readonly kind: 'locked' }
  | { readonly kind: 'unpaired' }
  | { readonly kind: 'pairing'; readonly expires: string; readonly attemptsLeft: number }
  | { readonly kind: 'revoked' }
  | { readonly kind: 'rogue' }
  | { readonly kind: 'no-access' }
  | {
    readonly kind: 'ready';
    readonly page: PageInfo | null;
    readonly pageProblem: PageProblem | null;
    readonly vaults: readonly VaultView[];
    /** Instances that are locked (or became unavailable) while others are open. */
    readonly locked: number;
    /** Open vaults with "No browser access". */
    readonly noAccess: number;
    /** A lookup that needs a confirmation in the app, or that was refused (CONFIRM_IN_APP, RATE_LIMITED …). */
    readonly lookupProblem: string | null;
  }
  | { readonly kind: 'error'; readonly code: string };

export type Request =
  | { readonly type: 'view'; readonly tabId: number }
  | { readonly type: 'start' }
  | { readonly type: 'open-app' }
  | { readonly type: 'pair-begin' }
  | { readonly type: 'pair-confirm'; readonly code: string }
  | { readonly type: 'pair-cancel' }
  | { readonly type: 'fill'; readonly instance: string; readonly ref: string; readonly confirmed: boolean }
  | { readonly type: 'fill-code'; readonly instance: string; readonly ref: string }
  | { readonly type: 'copy-code'; readonly instance: string; readonly ref: string }
  | { readonly type: 'disconnect' }
  | { readonly type: 'forget' };

/**
 * What a request did. `code` names a failure: a protocol error (CONFIRM_IN_APP, REPROMPT, RATE_LIMITED …), a fill
 * guard (FORM_HIDDEN, NO_FORM, PAGE_CHANGED, NO_CODE_FIELD) or a local one (CONFIRM_SITE, NOT_FOUND …).
 */
export type Outcome =
  | { readonly kind: 'done'; readonly what: 'filled' | 'copied' | 'started' | 'opened' | 'disconnected' | 'forgotten' }
  | { readonly kind: 'disconnected-locally' }
  | { readonly kind: 'failed'; readonly code: string; readonly attemptsLeft?: number };

export interface Response {
  readonly view?: View;
  readonly outcome?: Outcome;
}

const TYPES = new Set(['view', 'start', 'open-app', 'pair-begin', 'pair-confirm', 'pair-cancel', 'fill', 'fill-code',
  'copy-code', 'disconnect', 'forget']);

function isString(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max;
}

/** Checks the shape of a request from the popup; null for anything else. */
export function parseRequest(value: unknown): Request | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const m = value as Record<string, unknown>;
  if (typeof m.type !== 'string' || !TYPES.has(m.type)) {
    return null;
  }
  switch (m.type) {
    case 'view':
      return Number.isSafeInteger(m.tabId) ? { type: 'view', tabId: m.tabId as number } : null;
    case 'pair-confirm':
      return isString(m.code, 6) && /^\d{6}$/.test(m.code) ? { type: 'pair-confirm', code: m.code } : null;
    case 'fill':
      return isString(m.instance, 16) && isString(m.ref, 64) && typeof m.confirmed === 'boolean'
        ? { type: 'fill', instance: m.instance, ref: m.ref, confirmed: m.confirmed } : null;
    case 'fill-code':
    case 'copy-code':
      return isString(m.instance, 16) && isString(m.ref, 64) ? { type: m.type, instance: m.instance, ref: m.ref } : null;
    default:
      return { type: m.type } as Request;
  }
}

// ------------------------------------------------------------------ the inline menu's one request

/**
 * Where the inline menu's button was, in screen coordinates (CSS pixels, approximate): the extension window is
 * placed there when the browser cannot open the toolbar popup. Only a position, never anything of the page.
 */
export interface Anchor {
  readonly x: number;
  readonly y: number;
}

/**
 * The only message the inline menu's content script sends: "the user clicked the Hatchlock button, open the
 * extension's own UI". It carries no candidate, no secret and no URL; the background takes the page from the tabs
 * API and the sender (background/inline.ts).
 */
export interface InlineOpenRequest {
  readonly type: 'inline-open';
  readonly anchor: Anchor | null;
}

/** What the background did: opened the toolbar popup, an extension window, or nothing (refused or failed). */
export interface InlineOpenAnswer {
  readonly opened: 'popup' | 'window' | null;
}

const COORDINATE = 100_000;

/** Checks the shape of the inline menu's request; null for anything else. */
export function parseInlineRequest(value: unknown): InlineOpenRequest | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const m = value as Record<string, unknown>;
  if (m.type !== 'inline-open' || Object.keys(m).some((k) => k !== 'type' && k !== 'anchor')) {
    return null;
  }
  if (m.anchor === null || m.anchor === undefined) {
    return { type: 'inline-open', anchor: null };
  }
  if (typeof m.anchor !== 'object') {
    return null;
  }
  const a = m.anchor as Record<string, unknown>;
  const ok = (n: unknown): n is number => Number.isSafeInteger(n) && Math.abs(n as number) <= COORDINATE;
  return ok(a.x) && ok(a.y) ? { type: 'inline-open', anchor: { x: a.x, y: a.y } } : null;
}
