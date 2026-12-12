// Cards and identities on the bridge (API.md "Cards and identities"): `items` gives display data only and nothing
// beyond its keys; `values` gives exactly the parts asked for, and anything else in an answer ends the session.
import { beforeEach, describe, expect, it } from 'vitest';
import { Bridge, CARD_PARTS, IDENTITY_PARTS, parseItems, parseParts } from '../src/bridge/bridge';
import { importPairingKey } from '../src/bridge/crypto';
import { memoryPairingStore } from '../src/bridge/pairing-store';
import { BridgeFailure, PROTOCOL } from '../src/bridge/relay';
import type { Session } from '../src/bridge/session';
import type { PageInfo } from '../src/shared/messages';
import { FakeHatchlock } from './fake-hatchlock';

const A = '0123456789abcdef';
const SHOP: PageInfo = { origin: 'https://shop.example', scheme: 'https', host: 'shop.example', port: 443 };

let app: FakeHatchlock;
let bridge: Bridge;

async function code(error: Promise<unknown>): Promise<string> {
  try {
    await error;
  } catch (e) {
    return e instanceof BridgeFailure ? e.code : 'not a BridgeFailure';
  }
  return 'resolved';
}

function fails(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    return e instanceof BridgeFailure ? e.code : 'other';
  }
  return 'passed';
}

async function session(): Promise<Session> {
  const store = memoryPairingStore();
  bridge = new Bridge({ connect: app.connect, caller: app.caller, store, timeoutMs: 200 });
  const { pairingId, key } = app.pair();
  store.current = { pairingId, key: await importPairingKey(new Uint8Array(key)) };
  await bridge.connectAll(await bridge.status());
  return bridge.session(A)!;
}

function parts(...entries: [string, string][]): Uint8Array {
  const chunks: number[] = [];
  const push = (bytes: Uint8Array): void => {
    chunks.push(bytes.length >>> 24, (bytes.length >>> 16) & 0xff, (bytes.length >>> 8) & 0xff, bytes.length & 0xff,
      ...bytes);
  };
  for (const [name, value] of entries) {
    push(new TextEncoder().encode(name));
    push(new TextEncoder().encode(value));
  }
  return Uint8Array.from(chunks);
}

beforeEach(() => {
  app = new FakeHatchlock();
  app.addInstance(A, 'UNLOCKED', [], 'Work').items = [
    { kind: 'card', title: 'Visa private', brand: 'Visa', last4: '1111', values: { 'cc-number': '4111111111111111',
      'cc-exp': '2029-03', 'cc-csc': '123' } },
    { kind: 'card', title: 'Corporate', reprompt: true, values: { 'cc-number': '5555444433332222' } },
    { kind: 'identity', title: 'Home', values: { 'given-name': 'Ann', 'postal-code': '8001' } },
  ];
});

describe('items', () => {
  it('lists the kinds asked for with display data only', async () => {
    const s = await session();
    const items = await bridge.items(s, SHOP, ['card', 'identity']);
    expect(items.cards.map((c) => [c.title, c.brand, c.last4, c.reprompt, c.kind]))
      .toEqual([['Visa private', 'Visa', '1111', false, 'card'], ['Corporate', '', '', true, 'card']]);
    expect(items.identities.map((i) => [i.title, i.kind])).toEqual([['Home', 'identity']]);
    expect(app.requests.at(-1)).toMatchObject({ type: 'items', kinds: ['card', 'identity'] });
    const only = await bridge.items(s, SHOP, ['identity']);
    expect(only.cards).toEqual([]);
  });

  it('refuses an answer with anything beyond its keys: a field value above all', () => {
    const ok = { type: 'items', vault: 'Work', cards: [{ ref: 'r1', title: 'Visa', reprompt: false }] };
    expect(parseItems(A, ok, ['card']).cards).toHaveLength(1);
    const bad = [
      { ...ok, cards: [{ ref: 'r1', title: 'Visa', reprompt: false, number: '4111111111111111' }] },
      { ...ok, cards: [{ ref: 'r1', title: 'Visa', reprompt: false, last4: '41111' }] },
      { ...ok, cards: [{ ref: 'r1', title: 'Visa', reprompt: false, holder: 'Ann' }] },
      { ...ok, identities: [{ ref: 'r2', title: 'Home', reprompt: false }] }, // not asked for
      { type: 'items', vault: 'Work', identities: [{ ref: 'r2', title: 'Home', reprompt: false, brand: 'X' }] },
      { ...ok, cards: Array.from({ length: 11 }, (_, i) => ({ ref: `r${i}`, title: 'x', reprompt: false })) },
      { ...ok, candidates: [] },
      { ...ok, cardsTruncated: 'yes' },
      { ...ok, cardsTruncated: false },
      { ...ok, cards: [{ ref: 'r1', title: 'A', reprompt: false }, { ref: 'r1', title: 'B', reprompt: false }] },
      { ...ok, type: 'candidates' },
    ];
    for (const message of bad) {
      expect(fails(() => parseItems(A, message, message.identities === undefined ? ['card'] : ['identity'])),
        JSON.stringify(message)).toBe(PROTOCOL);
    }
  });

  it('passes the app\'s refusals on', async () => {
    const s = await session();
    expect(await code(bridge.items(s, { ...SHOP, origin: 'http://shop.example', scheme: 'http', port: 80 },
      ['card']))).toBe('NOT_SECURE');
    app.instances.get(A)!.itemsError = 'LOOKALIKE';
    expect(await code(bridge.items(s, SHOP, ['identity']))).toBe('LOOKALIKE');
    expect(s.alive).toBe(true);
  });
});

describe('values', () => {
  it('gives exactly the parts asked for', async () => {
    const s = await session();
    const items = await bridge.items(s, SHOP, ['card', 'identity']);
    const visa = items.cards[0]!;
    const values = await bridge.values(s, visa.ref, SHOP, 'card', ['cc-number', 'cc-exp']);
    expect(Object.fromEntries(values)).toEqual({ 'cc-number': '4111111111111111', 'cc-exp': '2029-03' });
    expect(app.valuesAsked).toEqual([['cc-number', 'cc-exp']]);
    const home = items.identities[0]!;
    expect(Object.fromEntries(await bridge.values(s, home.ref, SHOP, 'identity', ['postal-code'])))
      .toEqual({ 'postal-code': '8001' });
  });

  it('ends the session when the app gives a part that was not asked for, or another kind', async () => {
    let s = await session();
    let visa = (await bridge.items(s, SHOP, ['card'])).cards[0]!;
    app.extraPart = 'cc-csc';
    expect(await code(bridge.values(s, visa.ref, SHOP, 'card', ['cc-number']))).toBe(PROTOCOL);
    expect(s.alive).toBe(false);
    app.extraPart = null;
    app.wrongWhat = true;
    s = await session();
    visa = (await bridge.items(s, SHOP, ['card'])).cards[0]!;
    expect(await code(bridge.values(s, visa.ref, SHOP, 'card', ['cc-number']))).toBe(PROTOCOL);
  });

  it('passes REPROMPT, NO_VALUE and the budgets on, the session stays', async () => {
    const s = await session();
    const items = await bridge.items(s, SHOP, ['card']);
    expect(await code(bridge.values(s, items.cards[1]!.ref, SHOP, 'card', ['cc-number']))).toBe('REPROMPT');
    expect(await code(bridge.values(s, items.cards[0]!.ref, SHOP, 'card', ['cc-name']))).toBe('NO_VALUE');
    app.instances.get(A)!.secretError = 'CONFIRM_IN_APP';
    expect(await code(bridge.values(s, items.cards[0]!.ref, SHOP, 'card', ['cc-number']))).toBe('CONFIRM_IN_APP');
    expect(s.alive).toBe(true);
  });

  it('parses the list of parts strictly', () => {
    expect(parseParts(parts(['cc-number', '4111']), ['cc-number'])).toEqual(new Map([['cc-number', '4111']]));
    expect(parseParts(parts(['cc-number', '4111'], ['cc-csc', '1']), ['cc-number'])).toBeNull();
    expect(parseParts(parts(['cc-number', '4111'], ['cc-number', '5']), ['cc-number'])).toBeNull();
    expect(parseParts(parts(['cc-number', '4111']).subarray(0, 12), ['cc-number'])).toBeNull();
    expect(parseParts(Uint8Array.from([0, 0, 0, 1, 0x61, 0, 0, 0, 1, 0xff]), ['a'])).toBeNull(); // not UTF-8
    expect(parseParts(new Uint8Array(0), ['cc-number'])).toEqual(new Map());
  });

  it('knows the same parts as the app, never a PIN or a document number', () => {
    expect(CARD_PARTS).toHaveLength(9);
    expect(IDENTITY_PARTS).toHaveLength(18);
    for (const part of [...CARD_PARTS, ...IDENTITY_PARTS]) {
      expect(part).not.toMatch(/pin|document|passport/);
    }
  });
});
