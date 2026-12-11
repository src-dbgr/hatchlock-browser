import { decodePunycode } from './idn';
import type { LookalikeView, PageInfo } from './messages';

/**
 * The origin of the active tab's URL as the browser parsed it (concept 5.1, 6.2): only `https:` and `http:`
 * pages; scheme, ASCII host (A-labels, IPv6 in brackets) and port (explicit or the scheme's default). Paths,
 * queries and fragments never leave the browser.
 */
export function pageOf(url: string | undefined): PageInfo | null {
  if (url === undefined) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return null;
  }
  const scheme = parsed.protocol === 'https:' ? 'https' : 'http';
  const host = parsed.hostname;
  if (host === '' || parsed.origin === 'null') {
    return null;
  }
  const port = parsed.port === '' ? (scheme === 'https' ? 443 : 80) : Number(parsed.port);
  return { origin: parsed.origin, scheme, host, port };
}

/** The canonical caller O of this extension (API.md "Transport"), from its own id. */
export function callerOf(id: string, target: 'chrome' | 'firefox'): string {
  return target === 'firefox' ? `gecko:${id}` : `chromium:${id}`;
}

/** The browsers a pairing may name (the app refuses any other). */
export type BrowserName = 'Chrome' | 'Edge' | 'Brave' | 'Chromium' | 'Opera' | 'Vivaldi' | 'Firefox';

/**
 * The browser's name for the pairing (it is also the pairing's label). Chromium browsers name themselves in
 * `navigator.userAgentData.brands`; Brave hides its brand but has `navigator.brave`.
 */
export function browserName(target: 'chrome' | 'firefox', brands: readonly string[], brave: boolean): BrowserName {
  if (target === 'firefox') {
    return 'Firefox';
  }
  if (brave || brands.includes('Brave')) {
    return 'Brave';
  }
  if (brands.includes('Microsoft Edge')) {
    return 'Edge';
  }
  if (brands.includes('Opera') || brands.includes('Opera GX')) {
    return 'Opera';
  }
  if (brands.includes('Vivaldi')) {
    return 'Vivaldi';
  }
  if (brands.includes('Google Chrome')) {
    return 'Chrome';
  }
  return 'Chromium';
}

/**
 * A domain as the URL Standard serialises it, kept to what a saved site plausibly is: lower-case ASCII letters,
 * digits, hyphens and underscores, two labels or more of at most 63 characters.
 */
const DOMAIN = /^[a-z0-9_-]{1,63}(\.[a-z0-9_-]{1,63})+$/;
/** The last label of a host that the URL Standard parses as an IPv4 address ("ends in a number"). */
const NUMBER = /^(\d+|0x[0-9a-f]*)$/;

/**
 * The registrable domain of a `lookalike` (API.md), or null if it is not one: a canonical domain of at most 253
 * characters (no IP address, no trailing dot, every A-label decodable and not empty) that the browser's URL parser
 * leaves unchanged, and neither the page's host nor a parent domain of it.
 */
export function lookalikeHost(value: unknown, pageHost: string): string | null {
  if (typeof value !== 'string' || value.length > 253 || !DOMAIN.test(value)) {
    return null;
  }
  const labels = value.split('.');
  if (NUMBER.test(labels[labels.length - 1]!)) {
    return null;
  }
  if (labels.some((label) => /^xn--/.test(label) && !decodePunycode(label.slice(4)))) {
    return null;
  }
  let parsed: string;
  try {
    parsed = new URL(`https://${value}/`).hostname;
  } catch {
    return null;
  }
  if (parsed !== value || value === pageHost || pageHost.endsWith(`.${value}`)) {
    return null;
  }
  return value;
}

/** The `lookalike` of a `candidates` answer: an object of exactly `host` and `kind`, or null for anything else. */
export function lookalikeOf(value: unknown, pageHost: string): LookalikeView | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const keys = Object.keys(value);
  if (keys.length !== 2 || !keys.includes('host') || !keys.includes('kind')) {
    return null;
  }
  const v = value as Record<string, unknown>;
  const host = lookalikeHost(v.host, pageHost);
  if (host === null || (v.kind !== 'strong' && v.kind !== 'weak')) {
    return null;
  }
  return { host, kind: v.kind };
}
