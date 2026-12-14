/**
 * How the popup shows a host (concept 6.4): the MVP shows the punycode (A-label) form next to the Unicode form
 * whenever a label is an A-label, so a lookalike can never hide behind its Unicode rendering. Matching itself is
 * done by the app on ASCII hosts only.
 */

const BASE = 36;
const T_MIN = 1;
const T_MAX = 26;
const SKEW = 38;
const DAMP = 700;
const INITIAL_BIAS = 72;
const INITIAL_N = 128;

function adapt(delta: number, points: number, first: boolean): number {
  let d = first ? Math.floor(delta / DAMP) : delta >> 1;
  d += Math.floor(d / points);
  let k = 0;
  while (d > ((BASE - T_MIN) * T_MAX) >> 1) {
    d = Math.floor(d / (BASE - T_MIN));
    k += BASE;
  }
  return k + Math.floor(((BASE - T_MIN + 1) * d) / (d + SKEW));
}

function digit(code: number): number {
  if (code >= 48 && code <= 57) return code - 22; // 0-9 → 26-35
  if (code >= 65 && code <= 90) return code - 65; // A-Z
  if (code >= 97 && code <= 122) return code - 97; // a-z
  return BASE;
}

/** Decodes one punycode label (RFC 3492) without its `xn--` prefix; null if it is malformed. */
export function decodePunycode(input: string): string | null {
  const output: number[] = [];
  const basic = input.lastIndexOf('-');
  for (let j = 0; j < (basic < 0 ? 0 : basic); j++) {
    const c = input.charCodeAt(j);
    if (c >= 0x80) return null;
    output.push(c);
  }
  let n = INITIAL_N;
  let bias = INITIAL_BIAS;
  let i = 0;
  for (let index = basic > 0 ? basic + 1 : 0; index < input.length;) {
    const old = i;
    let w = 1;
    for (let k = BASE; ; k += BASE) {
      if (index >= input.length) return null;
      const d = digit(input.charCodeAt(index++));
      if (d >= BASE) return null;
      i += d * w;
      if (i > 0x10ffff * 64) return null;
      const t = k <= bias ? T_MIN : k >= bias + T_MAX ? T_MAX : k - bias;
      if (d < t) break;
      w *= BASE - t;
    }
    bias = adapt(i - old, output.length + 1, old === 0);
    n += Math.floor(i / (output.length + 1));
    i %= output.length + 1;
    if (n > 0x10ffff) return null;
    output.splice(i++, 0, n);
  }
  try {
    return String.fromCodePoint(...output);
  } catch {
    return null;
  }
}

/** The host with each A-label decoded (the host itself if it has none, or a label does not decode). */
export function unicodeHost(host: string): string {
  if (!/(^|\.)xn--/i.test(host)) {
    return host;
  }
  return host.split('.').map((label) => {
    if (!/^xn--/i.test(label)) return label;
    return decodePunycode(label.slice(4).toLowerCase()) ?? label;
  }).join('.');
}

/** The host for display: `unicode (punycode)` if any label is an A-label, else the host itself. */
export function displayHost(host: string): string {
  if (!/(^|\.)xn--/i.test(host)) {
    return host;
  }
  return `${unicodeHost(host)} (${host})`;
}
