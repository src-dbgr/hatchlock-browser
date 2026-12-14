/**
 * The messages between the popup and the background. The popup is an extension page; the background accepts
 * these only from it, and `disconnect` from the options page (never from a web page or another extension, see
 * background/wiring.ts). Nothing here ever carries a password or a code:
 * the background is the only part of the extension that sees a secret (concept 7.1).
 */

import { pageOf } from './origin';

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
  /** picked: the login the user chose in the app for this page ("Search in Hatchlock"); its host is the page's. */
  readonly match: 'exact' | 'site' | 'picked';
  readonly reprompt: boolean;
  readonly hasTotp: boolean;
  /**
   * The app's password check of this login (API.md "Browser bridge"): flags only, in this order, empty for none and
   * always for a re-prompt login. Never a password, a hash, a score or a count of other entries.
   */
  readonly health: readonly HealthFlag[];
}

/** What the app's password check found: weak, shared with another entry, set over a year ago, in a leak list. */
export type HealthFlag = 'weak' | 'reused' | 'old' | 'breached';

/** Every flag, in the order the app sends and the popup shows them. */
export const HEALTH_FLAGS: readonly HealthFlag[] = ['weak', 'reused', 'old', 'breached'];

/** A card or an identity (concept 5.7): there is no match, so it is offered on a page whose form takes it. */
export type ItemKind = 'card' | 'identity';

/**
 * The parts of an identity a fill gives only after a second click in the popup that names them (concept 5.7): the
 * birth date, the address and the phone. On an http page every part but the name and the e-mail address.
 */
export const SENSITIVE_PARTS: ReadonlySet<string> = new Set(['tel', 'street-address', 'address-line1',
  'address-line2', 'address-line3', 'address-level1', 'address-level2', 'postal-code', 'country-name', 'bday',
  'bday-day', 'bday-month', 'bday-year']);

/** The parts an identity fill on an http page gives without the second click. */
export const PLAIN_HTTP_PARTS: ReadonlySet<string> = new Set(['name', 'given-name', 'family-name', 'email']);

/** Whether an identity fill of these parts needs the popup's second click. */
export function needsSecondClick(parts: readonly string[], scheme: 'http' | 'https'): boolean {
  return scheme === 'http' || parts.some((p) => SENSITIVE_PARTS.has(p));
}

/**
 * A card or an identity as the app lists it for a page's payment or address form: display data only. Never a card
 * number, a name, an address or anything else of the entry's fields.
 */
export interface ItemView {
  readonly instance: string;
  readonly ref: string;
  readonly kind: ItemKind;
  readonly title: string;
  /** A card's brand ("Visa"), '' for none or an identity. */
  readonly brand: string;
  /** The last four digits of a card's number as the app's lists show them, '' while the vault's hint is off. */
  readonly last4: string;
  readonly reprompt: boolean;
}

export interface VaultView {
  readonly instance: string;
  readonly vault: string;
  readonly candidates: readonly CandidateView[];
  readonly truncated: boolean;
  /** The cards and identities for the page's form, only for the kinds it has fields for (concept 5.7). */
  readonly cards?: readonly ItemView[];
  readonly identities?: readonly ItemView[];
  /** The app lists at most 10 of a kind: there are more. */
  readonly itemsTruncated?: boolean;
  /** The app could not run its password check for this vault (no room): the popup says "not checked". */
  readonly healthUnavailable?: boolean;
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

/** The options of *Generate a password for this site*: characters (length and classes) or passphrase words. */
export type GenerateOptions =
  | { readonly mode: 'characters'; readonly length: number; readonly classes: string }
  | { readonly mode: 'words'; readonly words: number };

/** The app's generator defaults (32 characters of all classes; passphrases of 6 words), shown in the form. */
export const GENERATE_DEFAULTS = { length: 32, classes: 'luds', words: 6 } as const;
export const GENERATE_LIMITS = { minLength: 8, maxLength: 128, minWords: 5, maxWords: 10 } as const;

/**
 * What the app proposes to write (API.md "Saving and generating"), shown in the popup for confirmation: a new login
 * for the page's origin, or the login it updates. Never a password.
 */
export interface ProposalView {
  readonly instance: string;
  readonly token: string;
  readonly kind: 'save' | 'generate';
  readonly action: 'create' | 'update';
  readonly title: string;
  readonly username: string;
  readonly host: string;
  /** A saved site this page may be a sister of (a weak lookalike): a notice in the confirmation. */
  readonly lookalike: string | null;
}

/** What the app copies to the system clipboard for a click in the popup (never the extension: concept 5.3). */
export type CopyWhat = 'username' | 'password' | 'totp';

const COPY_WHAT: ReadonlySet<string> = new Set(['username', 'password', 'totp']);

/**
 * The login just filled on this tab (same origin, within minutes, same session) whose entry has a one-time code,
 * offered first on a page with a one-time-code field: *Fill code* without choosing it again. An offer only.
 */
export interface CodeOffer {
  readonly instance: string;
  readonly ref: string;
}

/**
 * The one-time code after a fill, with *Copy the one-time code after filling a login* on: the app copied it (its
 * period and the seconds it is still valid, never the code), or why it did not (a failure code).
 */
export type CodeAfterFill =
  | { readonly copied: true; readonly period: number; readonly remaining: number }
  | { readonly copied: false; readonly code: string };

/**
 * Why the page gets no candidates. `no-grant`: the browser does not let the extension read the active tab (its URL
 * is not given): there is no `activeTab` grant for it and no host permission. The toolbar popup always has one (its
 * click grants it) except on pages the browser never grants (`chrome://` …); the side panel, which stays open
 * across tab switches, has one only after the user invoked Hatchlock on that page (button, shortcut).
 */
export type PageProblem = 'unsupported' | 'origin-mismatch' | 'no-grant';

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
  /**
   * The side panel only: the page could be read through the inline menu's host permissions, not through a fresh
   * user action on it, so nothing was probed and nothing went to the app; the panel offers *Show logins for <host>*.
   */
  | { readonly kind: 'ask'; readonly page: PageInfo }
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
    /** The login just filled on this tab, offered first for its code: only on a page with a one-time-code field. */
    readonly codeOffer?: CodeOffer;
    /** The parts the page's payment and address forms would receive (autocomplete tokens), named before *Fill*. */
    readonly formParts?: { readonly card: readonly string[]; readonly identity: readonly string[] };
    /**
     * The page's login form is in a frame that is not filled (concept 6.6): `sandboxed` (sandboxed, an opaque origin,
     * no address of its own, nested in another frame), or `other-site` (a frame of another origin than the page,
     * named by its origin; only frames of the page's own origin are filled). `openable`: the frame has an http or
     * https address of its own, which *Open <host> in a new tab* opens (`open-frame-tab`; the address stays in the
     * background).
     */
    readonly frameRefused?: { readonly reason: 'sandboxed' }
      | { readonly reason: 'other-site'; readonly origin: string; readonly openable?: true };
  }
  | { readonly kind: 'error'; readonly code: string };

export type Request =
  /**
   * `show`: the origin of the page the side panel's user asked for (*Show logins for <host>*), or of the page whose
   * view the panel already got; without it the panel's view of a page reached only through host permissions is
   * `ask`. The view is built only while the tab still shows exactly that origin (`ask` for another one).
   */
  | { readonly type: 'view'; readonly tabId: number; readonly show?: string }
  /**
   * The toolbar popup's *Open in side panel*: the page the popup shows (its tab and origin, as the popup's view
   * found them under the grant of the popup's click) may be shown by the panel without asking first.
   */
  | { readonly type: 'panel-handoff' }
  | { readonly type: 'start' }
  | { readonly type: 'open-app' }
  | { readonly type: 'pair-begin' }
  | { readonly type: 'pair-confirm'; readonly code: string }
  | { readonly type: 'pair-cancel' }
  | { readonly type: 'fill'; readonly instance: string; readonly ref: string; readonly confirmed: boolean }
  | { readonly type: 'fill-code'; readonly instance: string; readonly ref: string }
  /** `confirmed`: the popup's confirmation of a `site` match naming both hosts (a password or a code, as a fill). */
  | { readonly type: 'copy'; readonly instance: string; readonly ref: string; readonly what: CopyWhat;
    readonly confirmed: boolean }
  | { readonly type: 'disconnect' }
  | { readonly type: 'forget' }
  | { readonly type: 'save'; readonly instance: string }
  | { readonly type: 'generate-prepare' }
  | { readonly type: 'generate'; readonly instance: string; readonly username: string;
    readonly options: GenerateOptions }
  | { readonly type: 'write-confirm'; readonly instance: string; readonly token: string }
  | { readonly type: 'write-cancel'; readonly instance: string; readonly token: string }
  /** *Search in Hatchlock*: the app shows a picker for the page; only the origin goes, never a query. */
  | { readonly type: 'pick'; readonly instance: string }
  /** *Open in Hatchlock*: the app shows its password check at this login (nothing comes back but "opened"). */
  | { readonly type: 'open-health'; readonly instance: string; readonly ref: string }
  /** *Fill* of a card or an identity into the page's payment or address form (concept 5.7). */
  | { readonly type: 'fill-item'; readonly instance: string; readonly ref: string; readonly confirmed: boolean }
  /** *Open <host> in a new tab*: the login frame of another site the last view named (it carries no address). */
  | { readonly type: 'open-frame-tab' };

/**
 * What a request did. `code` names a failure: a protocol error (CONFIRM_IN_APP, REPROMPT, RATE_LIMITED …), a fill
 * guard (FORM_HIDDEN, NO_FORM, PAGE_CHANGED, NO_CODE_FIELD) or a local one (CONFIRM_SITE, NOT_FOUND …).
 */
export type Outcome =
  | { readonly kind: 'done'; readonly what: 'filled' | 'started' | 'opened' | 'disconnected' | 'forgotten'
    | 'created' | 'updated' | 'cancelled' | 'picking' | 'health-shown' | 'tab-opened';
    /** Only for a filled login, with *Copy the one-time code after filling a login* on and an entry with a code. */
    readonly code?: CodeAfterFill }
  /**
   * The app copied a value to the system clipboard (it clears it after 20 s). For a code, its period and the whole
   * seconds it is still valid, never the code; nothing here is ever a value.
   */
  | { readonly kind: 'copied'; readonly what: CopyWhat; readonly period?: number; readonly remaining?: number }
  | { readonly kind: 'proposal'; readonly proposal: ProposalView }
  /** The page has a new-password field: the generate form, with the username of a visible field as a suggestion. */
  | { readonly kind: 'generate-form'; readonly username: string }
  | { readonly kind: 'disconnected-locally' }
  | { readonly kind: 'failed'; readonly code: string; readonly attemptsLeft?: number; readonly site?: string };

export interface Response {
  readonly view?: View;
  readonly outcome?: Outcome;
}

const TYPES = new Set(['view', 'panel-handoff', 'start', 'open-app', 'pair-begin', 'pair-confirm', 'pair-cancel',
  'fill', 'fill-code', 'copy', 'disconnect', 'forget', 'save', 'generate-prepare', 'generate', 'write-confirm',
  'write-cancel', 'pick', 'open-health', 'fill-item', 'open-frame-tab']);

const TOKEN = /^[A-Za-z0-9_-]{22}$/;
/** The longest username the app saves (UTF-16 code units). */
export const MAX_USERNAME = 256;

function parseOptions(value: unknown): GenerateOptions | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const o = value as Record<string, unknown>;
  if (o.mode === 'characters' && Number.isInteger(o.length) && typeof o.classes === 'string'
    && /^(?!.*(.).*\1)[luds]{1,4}$/.test(o.classes) && (o.length as number) >= GENERATE_LIMITS.minLength
    && (o.length as number) <= GENERATE_LIMITS.maxLength) {
    return { mode: 'characters', length: o.length as number, classes: o.classes };
  }
  if (o.mode === 'words' && Number.isInteger(o.words) && (o.words as number) >= GENERATE_LIMITS.minWords
    && (o.words as number) <= GENERATE_LIMITS.maxWords) {
    return { mode: 'words', words: o.words as number };
  }
  return null;
}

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
      if (!Number.isSafeInteger(m.tabId) || (m.show !== undefined && !(isString(m.show, 300)
        && pageOf(m.show)?.origin === m.show))) {
        return null;
      }
      return typeof m.show === 'string' ? { type: 'view', tabId: m.tabId as number, show: m.show }
        : { type: 'view', tabId: m.tabId as number };
    case 'pair-confirm':
      return isString(m.code, 6) && /^\d{6}$/.test(m.code) ? { type: 'pair-confirm', code: m.code } : null;
    case 'fill':
      return isString(m.instance, 16) && isString(m.ref, 64) && typeof m.confirmed === 'boolean'
        ? { type: 'fill', instance: m.instance, ref: m.ref, confirmed: m.confirmed } : null;
    case 'fill-item':
      return isString(m.instance, 16) && isString(m.ref, 64) && typeof m.confirmed === 'boolean'
        ? { type: 'fill-item', instance: m.instance, ref: m.ref, confirmed: m.confirmed } : null;
    case 'fill-code':
    case 'open-health':
      return isString(m.instance, 16) && isString(m.ref, 64) ? { type: m.type, instance: m.instance, ref: m.ref } : null;
    case 'copy':
      return isString(m.instance, 16) && isString(m.ref, 64) && typeof m.what === 'string' && COPY_WHAT.has(m.what)
        && typeof m.confirmed === 'boolean'
        ? { type: 'copy', instance: m.instance, ref: m.ref, what: m.what as CopyWhat, confirmed: m.confirmed } : null;
    case 'save':
    case 'pick':
      return isString(m.instance, 16) ? { type: m.type, instance: m.instance } : null;
    case 'generate': {
      const options = parseOptions(m.options);
      return isString(m.instance, 16) && isString(m.username, MAX_USERNAME) && options !== null
        ? { type: 'generate', instance: m.instance, username: m.username, options } : null;
    }
    case 'write-confirm':
    case 'write-cancel':
      return isString(m.instance, 16) && isString(m.token, 22) && TOKEN.test(m.token)
        ? { type: m.type, instance: m.instance, token: m.token } : null;
    default:
      return { type: m.type } as Request;
  }
}

// ------------------------------------------------------------------ the inline menu's one request

/**
 * The only message the inline menu's content script sends: "the user clicked the Hatchlock button, open the
 * extension's own UI". It carries nothing at all: no candidate, no secret, no URL and no position (the background
 * takes the page from the tabs API and the sender, and places its window itself; background/inline.ts).
 */
export interface InlineOpenRequest {
  readonly type: 'inline-open';
}

/** What the background did: opened the toolbar popup, an extension window, or nothing (refused or failed). */
export interface InlineOpenAnswer {
  readonly opened: 'popup' | 'window' | null;
}

/** Checks the shape of the inline menu's request (exactly `{ type: 'inline-open' }`); null for anything else. */
export function parseInlineRequest(value: unknown): InlineOpenRequest | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const keys = Object.keys(value);
  return keys.length === 1 && keys[0] === 'type' && (value as { type?: unknown }).type === 'inline-open'
    ? { type: 'inline-open' } : null;
}
