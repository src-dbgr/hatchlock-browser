// The background's side of cards and identities (concept 5.7): offered only for a page's payment or address form and
// only with their switches on, a card only on https and never on a page that imitates a saved site; a fill checks the
// form first, asks the app for exactly the parts its fields need, and hands only those to the page.
import { beforeEach, describe, expect, it } from 'vitest';
import { Controller, type InjectTarget, type Injector, type TabInfo } from '../src/background/controller';
import { Bridge } from '../src/bridge/bridge';
import { importPairingKey } from '../src/bridge/crypto';
import { memoryPairingStore } from '../src/bridge/pairing-store';
import type { FillMode, FillResult } from '../src/page/inject';
import type { ItemView, View } from '../src/shared/messages';
import { DEFAULT_SETTINGS, type Settings } from '../src/shared/settings';
import { FakeHatchlock, type FakeInstance } from './fake-hatchlock';

const A = '0123456789abcdef';
const TAB = 3;

interface Call {
  mode: FillMode;
  write: boolean;
  values?: Readonly<Record<string, string>>;
  expected?: readonly string[];
}

class FormInjector implements Injector {
  origin = 'https://shop.example';
  /** What the check of a card or identity form finds: the parts its fields need. */
  parts: Record<string, readonly string[]> = { card: ['cc-number', 'cc-exp'], identity: ['given-name', 'email'] };
  forms = { card: true, identity: true, cardParts: this.parts.card!, identityParts: this.parts.identity! };
  result: FillResult | null = null;
  calls: Call[] = [];

  async probe(tabId: number) {
    return { origin: this.origin, target: { tabId, frameId: 0, documentId: 'doc-7' } };
  }

  async fill(_target: InjectTarget, _origin: string, mode: FillMode, write: boolean, _first: string, _second: string,
    values?: Readonly<Record<string, string>>, expected?: readonly string[]): Promise<FillResult | null> {
    this.calls.push({ mode, write, ...(values === undefined ? {} : { values: { ...values } }),
      ...(expected === undefined ? {} : { expected: [...expected] }) });
    if (this.result !== null && mode !== 'forms') {
      return this.result;
    }
    const parts = this.parts[mode] ?? [];
    return mode === 'forms' ? { ok: true, username: false, password: false, code: false, forms: this.forms }
      : { ok: true, username: false, password: false, code: false, parts, targets: parts.map((p, i) => `${p}@${i}`) };
  }
}

let app: FakeHatchlock;
let instance: FakeInstance;
let injector: FormInjector;
let tab: TabInfo;
let settings: Settings;
let controller: Controller;

beforeEach(async () => {
  app = new FakeHatchlock();
  instance = app.addInstance(A, 'UNLOCKED', [], 'Work');
  instance.items = [
    { kind: 'card', title: 'Visa private', brand: 'Visa', last4: '1111', values: { 'cc-number': '4111111111111111',
      'cc-exp': '2029-03', 'cc-csc': '123', 'cc-name': 'Ann Example' } },
    { kind: 'card', title: 'Corporate', reprompt: true, values: { 'cc-number': '5555444433332222' } },
    { kind: 'identity', title: 'Home', values: { 'given-name': 'Ann', 'postal-code': '8001', email: 'a@example.org' } },
  ];
  injector = new FormInjector();
  tab = { active: true, url: 'https://shop.example/checkout' };
  settings = DEFAULT_SETTINGS;
  const store = memoryPairingStore();
  const bridge = new Bridge({ connect: app.connect, caller: app.caller, store, timeoutMs: 200 });
  const { pairingId, key } = app.pair();
  store.current = { pairingId, key: await importPairingKey(new Uint8Array(key)) };
  controller = new Controller(bridge, { get: async () => tab }, injector, 'Chrome', async () => settings);
});

async function view(): Promise<Extract<View, { kind: 'ready' }>> {
  const v = (await controller.handle({ type: 'view', tabId: TAB })).view!;
  if (v.kind !== 'ready') throw new Error(v.kind);
  return v;
}

async function items(): Promise<ItemView[]> {
  const v = await view();
  return v.vaults.flatMap((vault) => [...vault.cards ?? [], ...vault.identities ?? []]);
}

describe('offering cards and identities', () => {
  it('lists both kinds for a page with both forms, display data only', async () => {
    const list = await items();
    expect(list.map((i) => [i.kind, i.title, i.brand, i.last4, i.reprompt])).toEqual([
      ['card', 'Visa private', 'Visa', '1111', false], ['card', 'Corporate', '', '', true],
      ['identity', 'Home', '', '', false]]);
    expect(JSON.stringify(list)).not.toMatch(/4111111111111111|2029|Ann|8001/);
    expect(injector.calls.filter((c) => c.write)).toEqual([]);
  });

  it('asks only for the kinds the page has a form for', async () => {
    injector.forms = { ...injector.forms, card: false };
    expect((await items()).map((i) => i.kind)).toEqual(['identity']);
    expect(app.requests.filter((r) => r.type === 'items').at(-1)).toMatchObject({ kinds: ['identity'] });
    injector.forms = { ...injector.forms, card: false, identity: false };
    expect(await items()).toEqual([]);
  });

  it('asks for nothing with the switches off, and does not even look at the page', async () => {
    settings = { ...DEFAULT_SETTINGS, cards: false, identities: false };
    expect(await items()).toEqual([]);
    expect(injector.calls).toEqual([]);
    expect(app.requests.filter((r) => r.type === 'items')).toEqual([]);
    settings = { ...DEFAULT_SETTINGS, cards: false };
    expect((await items()).map((i) => i.kind)).toEqual(['identity']);
  });

  it('no card on an http page', async () => {
    injector.origin = 'http://shop.example';
    tab = { active: true, url: 'http://shop.example/checkout' };
    expect((await items()).map((i) => i.kind)).toEqual(['identity']);
  });

  it('nothing on a page that imitates a saved site', async () => {
    instance.lookalikes = { 'shop.example': { host: 'shop.com', kind: 'strong' } };
    expect(await items()).toEqual([]);
    expect(app.requests.filter((r) => r.type === 'items')).toEqual([]);
  });
});

describe('filling a card or an identity', () => {
  it('checks the form, asks the app for exactly its parts, and gives the page only those', async () => {
    const visa = (await items()).find((i) => i.title === 'Visa private')!;
    injector.calls = [];
    const outcome = (await controller.handle({ type: 'fill-item', instance: A, ref: visa.ref, confirmed: false })).outcome;
    expect(outcome).toEqual({ kind: 'done', what: 'filled' });
    expect(app.valuesAsked).toEqual([['cc-number', 'cc-exp']]);
    expect(injector.calls).toEqual([
      { mode: 'card', write: false },
      { mode: 'card', write: true, values: { 'cc-number': '4111111111111111', 'cc-exp': '2029-03' },
        expected: ['cc-number@0', 'cc-exp@1'] },
    ]);
  });

  it('fills an identity the same way', async () => {
    const home = (await items()).find((i) => i.kind === 'identity')!;
    injector.calls = [];
    await controller.handle({ type: 'fill-item', instance: A, ref: home.ref, confirmed: false });
    expect(injector.calls.at(-1)).toEqual({ mode: 'identity', write: true,
      values: { 'given-name': 'Ann', email: 'a@example.org' }, expected: ['given-name@0', 'email@1'] });
  });

  it('asks the app for nothing when the form has no field for it, or is hidden', async () => {
    const visa = (await items()).find((i) => i.title === 'Visa private')!;
    injector.parts = { card: [] };
    expect((await controller.handle({ type: 'fill-item', instance: A, ref: visa.ref, confirmed: false })).outcome)
      .toEqual({ kind: 'failed', code: 'NO_FORM_FIELDS' });
    injector.result = { ok: false, reason: 'FORM_HIDDEN' };
    expect((await controller.handle({ type: 'fill-item', instance: A, ref: visa.ref, confirmed: false })).outcome)
      .toEqual({ kind: 'failed', code: 'FORM_HIDDEN' });
    injector.result = { ok: false, reason: 'NO_FORM' };
    expect((await controller.handle({ type: 'fill-item', instance: A, ref: visa.ref, confirmed: false })).outcome)
      .toEqual({ kind: 'failed', code: 'FORM_CHOOSE' });
    expect(app.valuesAsked).toEqual([]);
  });

  it('refuses with the switch off before touching the page or the app', async () => {
    const list = await items();
    injector.calls = [];
    settings = { ...DEFAULT_SETTINGS, cards: false, identities: false };
    for (const [item, code] of [[list[0]!, 'CARDS_OFF'], [list[2]!, 'IDENTITIES_OFF']] as const) {
      expect((await controller.handle({ type: 'fill-item', instance: A, ref: item.ref, confirmed: false })).outcome)
        .toEqual({ kind: 'failed', code });
    }
    expect(injector.calls).toEqual([]);
    expect(app.valuesAsked).toEqual([]);
  });

  it('passes a protected card on (the app asks for the master passphrase) and writes nothing', async () => {
    const corporate = (await items()).find((i) => i.title === 'Corporate')!;
    injector.calls = [];
    expect((await controller.handle({ type: 'fill-item', instance: A, ref: corporate.ref, confirmed: false })).outcome)
      .toEqual({ kind: 'failed', code: 'ITEM_REPROMPT' });
    expect(injector.calls.filter((c) => c.write)).toEqual([]);
  });

  it('refuses a ref it did not list, and a page that changed', async () => {
    const visa = (await items()).find((i) => i.title === 'Visa private')!;
    expect((await controller.handle({ type: 'fill-item', instance: A, ref: 'AAAAAAAAAAAAAAAAAAAAAA', confirmed: false })).outcome)
      .toEqual({ kind: 'failed', code: 'NOT_FOUND' });
    tab = { active: true, url: 'https://evil.example/' };
    expect((await controller.handle({ type: 'fill-item', instance: A, ref: visa.ref, confirmed: false })).outcome)
      .toEqual({ kind: 'failed', code: 'PAGE_CHANGED' });
    expect(app.valuesAsked).toEqual([]);
  });

  it('a login ref is no card, a card ref no login', async () => {
    instance.logins.push({ title: 'Shop', username: 'ann', password: 'pw', host: 'shop.example',
      matchedHost: 'shop.example', match: 'exact' });
    const v = await view();
    const login = v.vaults[0]!.candidates[0]!;
    const card = v.vaults[0]!.cards![0]!;
    expect((await controller.handle({ type: 'fill-item', instance: A, ref: login.ref, confirmed: false })).outcome)
      .toEqual({ kind: 'failed', code: 'NOT_FOUND' });
    expect((await controller.handle({ type: 'fill', instance: A, ref: card.ref, confirmed: false })).outcome)
      .toEqual({ kind: 'failed', code: 'NOT_FOUND' });
  });

  it('an identity\'s address, phone or birth date only with the second click naming them', async () => {
    injector.parts.identity = ['given-name', 'postal-code', 'bday'];
    injector.forms = { ...injector.forms, identityParts: injector.parts.identity };
    const home = (await items()).find((i) => i.kind === 'identity')!;
    expect((await controller.handle({ type: 'fill-item', instance: A, ref: home.ref, confirmed: false })).outcome)
      .toEqual({ kind: 'failed', code: 'CONFIRM_PARTS' });
    expect(app.valuesAsked).toEqual([]);
    expect((await controller.handle({ type: 'fill-item', instance: A, ref: home.ref, confirmed: true })).outcome)
      .toEqual({ kind: 'done', what: 'filled' });
    expect(app.valuesAsked).toEqual([['given-name', 'postal-code', 'bday']]);
  });

  it('on an http page every identity fill needs the second click', async () => {
    injector.origin = 'http://shop.example';
    tab = { active: true, url: 'http://shop.example/checkout' };
    const home = (await items()).find((i) => i.kind === 'identity')!;
    expect((await controller.handle({ type: 'fill-item', instance: A, ref: home.ref, confirmed: false })).outcome)
      .toEqual({ kind: 'failed', code: 'CONFIRM_PARTS' });
    expect((await controller.handle({ type: 'fill-item', instance: A, ref: home.ref, confirmed: true })).outcome)
      .toEqual({ kind: 'done', what: 'filled' });
  });

  it('gives no part the popup did not name (the form changed since)', async () => {
    const v = await view();
    expect(v.formParts).toEqual({ card: ['cc-number', 'cc-exp'], identity: ['given-name', 'email'] });
    const visa = v.vaults[0]!.cards!.find((i) => i.title === 'Visa private')!;
    injector.parts.card = ['cc-number', 'cc-exp', 'cc-csc'];
    expect((await controller.handle({ type: 'fill-item', instance: A, ref: visa.ref, confirmed: false })).outcome)
      .toEqual({ kind: 'failed', code: 'PAGE_CHANGED' });
    expect(app.valuesAsked).toEqual([]);
  });

  it('names the click in the app every card needs, and the identity scope', async () => {
    const list = await items();
    app.cardAllowed = false;
    app.identitiesAllowed = false;
    expect((await controller.handle({ type: 'fill-item', instance: A, ref: list[0]!.ref, confirmed: false })).outcome)
      .toEqual({ kind: 'failed', code: 'CARD_CONFIRM' });
    expect((await controller.handle({ type: 'fill-item', instance: A, ref: list[2]!.ref, confirmed: false })).outcome)
      .toEqual({ kind: 'failed', code: 'NO_IDENTITIES' });
    expect(injector.calls.filter((c) => c.write)).toEqual([]);
  });
});
