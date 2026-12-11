import type { PageInfo } from './messages';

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
