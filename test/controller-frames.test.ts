// Logins inside frames (concept 6.6): which frame the view offers, that only a frame of the top page's own origin is
// filled (a frame of another site is named, never offered: its sandbox flags cannot be verified), that a click acts
// only on that document while the top page is still there, and that sandboxed frames and opaque origins are never
// offered or filled.
import { beforeEach, describe, expect, it } from 'vitest';
import { Controller, chooseFrame, frameFillable, frameTabUrl, type InjectTarget, type Injector, type ProbedFrame,
  type TabInfo, type TabsApi } from '../src/background/controller';
import { Bridge } from '../src/bridge/bridge';
import { importPairingKey } from '../src/bridge/crypto';
import { memoryPairingStore } from '../src/bridge/pairing-store';
import type { FillMode, FillResult } from '../src/page/inject';
import type { View } from '../src/shared/messages';
import { FakeHatchlock } from './fake-hatchlock';

const A = '0123456789abcdef';
const TAB = 7;
const TOP: InjectTarget = { tabId: TAB, frameId: 0, documentId: 'doc-top' };

function frame(over: Partial<ProbedFrame> & { frameId: number; documentId?: string }): ProbedFrame {
  const { frameId, documentId, ...rest } = over;
  return { origin: 'https://login.idp.example', top: false, own: true, focused: false, login: false, child: true,
    address: null, target: { tabId: TAB, frameId, documentId: documentId ?? `doc-${frameId}` }, ...rest };
}

const top = (over: Partial<ProbedFrame> = {}): ProbedFrame => frame({ frameId: 0, documentId: 'doc-top', top: true,
  child: false, origin: SHOP, ...over });
const SHOP = 'https://shop.example';
const choose = (t: InjectTarget, frames: ProbedFrame[]) => chooseFrame(t, SHOP, frames);

describe('frameFillable', () => {
  it('takes a frame of its own with an http or https origin', () => {
    expect(frameFillable(frame({ frameId: 3 }))).toBe(true);
    expect(frameFillable(frame({ frameId: 3, origin: 'http://intranet.example:8080' }))).toBe(true);
  });

  it('never a sandboxed or opaque document, one without its own address, or the top', () => {
    expect(frameFillable(frame({ frameId: 3, origin: 'null' }))).toBe(false);
    expect(frameFillable(frame({ frameId: 3, origin: 'null', own: true }))).toBe(false);
    expect(frameFillable(frame({ frameId: 3, own: false }))).toBe(false); // <iframe sandbox>, about:srcdoc, blob:
    expect(frameFillable(frame({ frameId: 3, top: true }))).toBe(false);
    // nested in another frame: a sandbox an intermediate frame set would be invisible
    expect(frameFillable(frame({ frameId: 3, child: false }))).toBe(false);
    expect(frameFillable(frame({ frameId: 0 }))).toBe(false);
    expect(frameFillable(frame({ frameId: 3, origin: 'chrome-extension://abc' }))).toBe(false);
    expect(frameFillable(frame({ frameId: 3, origin: 'file://' }))).toBe(false);
    expect(frameFillable(frame({ frameId: 3, origin: 'https://login.idp.example/path' }))).toBe(false);
  });
});

describe('chooseFrame', () => {
  it('keeps the top document when it has a focused field or a password field', () => {
    const idp = frame({ frameId: 3, login: true });
    expect(choose(TOP, [top({ focused: true }), frame({ frameId: 3, focused: true, login: true })]))
      .toEqual({ frame: null, refused: false });
    expect(choose(TOP, [top({ login: true }), idp])).toEqual({ frame: null, refused: false });
  });

  it('takes the one frame with a focused field when the top has no password field', () => {
    const idp = frame({ frameId: 3, focused: true, login: true });
    expect(choose(TOP, [top(), idp, frame({ frameId: 4, login: true })]).frame).toBe(idp);
  });

  it('focus spoofing: a frame that takes the focus never takes over a top page with a password field', () => {
    const ad = frame({ frameId: 3, origin: 'https://ads.evil.example', focused: true, login: true });
    expect(choose(TOP, [top({ login: true }), ad])).toEqual({ frame: null, refused: false });
  });

  it('else the one frame with a password field', () => {
    const idp = frame({ frameId: 3, login: true });
    expect(choose(TOP, [top(), frame({ frameId: 2 }), idp]).frame).toBe(idp);
  });

  it('several candidates: the top stays (no guessing)', () => {
    expect(choose(TOP, [top(), frame({ frameId: 3, login: true }), frame({ frameId: 4, login: true })]))
      .toEqual({ frame: null, refused: false });
    expect(choose(TOP, [top(), frame({ frameId: 3, focused: true }), frame({ frameId: 4, focused: true })]))
      .toEqual({ frame: null, refused: false });
  });

  it('a sandboxed or opaque frame is refused, and never replaced by another frame', () => {
    const fine = frame({ frameId: 4, login: true });
    expect(choose(TOP, [top(), frame({ frameId: 3, origin: 'null', focused: true, login: true }), fine]))
      .toEqual({ frame: null, refused: true });
    expect(choose(TOP, [top(), frame({ frameId: 3, own: false, login: true })]))
      .toEqual({ frame: null, refused: true });
  });

  it('only with the top document the top probe checked (Chrome: the same document id)', () => {
    const idp = frame({ frameId: 3, login: true });
    expect(choose(TOP, [idp])).toEqual({ frame: null, refused: false });
    expect(choose(TOP, [top({ target: { tabId: TAB, frameId: 0, documentId: 'doc-other' } }), idp]))
      .toEqual({ frame: null, refused: false });
    expect(choose({ tabId: TAB, frameId: 0 }, [top({ target: { tabId: TAB, frameId: 0 } }), idp]).frame)
      .toBe(idp);
  });

  it('firefox (no document ids): frame 0 counts as the top only with the top page\'s origin', () => {
    const idp = frame({ frameId: 3, login: true });
    const noIds: InjectTarget = { tabId: TAB, frameId: 0 };
    expect(choose(noIds, [top({ origin: 'https://evil.example', target: noIds }), idp]))
      .toEqual({ frame: null, refused: false });
    expect(choose(noIds, [top({ target: noIds }), idp]).frame).toBe(idp);
  });

  it('a frame that says it is the top, or a frame of another tab, is never chosen', () => {
    expect(choose(TOP, [top(), frame({ frameId: 3, top: true, login: true })]))
      .toEqual({ frame: null, refused: true });
    expect(choose(TOP, [top(), { ...frame({ frameId: 3, login: true }),
      target: { tabId: 99, frameId: 3, documentId: 'doc-3' } }])).toEqual({ frame: null, refused: false });
  });
});

interface FillCall {
  target: InjectTarget;
  origin: string;
  mode: FillMode;
  write: boolean;
  first: string;
  second: string;
}

class FrameInjector implements Injector {
  topOrigin = SHOP;
  list: ProbedFrame[] = [];
  framesFail = false;
  result: FillResult = { ok: true, username: true, password: true, code: false };
  calls: FillCall[] = [];
  looks = 0;

  async probe(tabId: number) {
    return { origin: this.topOrigin, target: { tabId, frameId: 0, documentId: 'doc-top' } };
  }

  async frames(tabId: number): Promise<readonly ProbedFrame[]> {
    if (this.framesFail) {
      throw new Error('no access');
    }
    return this.list.map((f) => ({ ...f, target: { ...f.target, tabId } }));
  }

  async fill(target: InjectTarget, origin: string, mode: FillMode, write: boolean, first: string,
    second: string): Promise<FillResult | null> {
    if (mode === 'forms') {
      this.looks += 1;
      return { ok: true, username: false, password: false, code: false,
        forms: { card: true, identity: true, cardParts: ['cc-number'], identityParts: ['email'] } };
    }
    this.calls.push({ target, origin, mode, write, first, second });
    return this.result;
  }
}

let app: FakeHatchlock;
let store: ReturnType<typeof memoryPairingStore>;
let injector: FrameInjector;
let tab: TabInfo;
let controller: Controller;

beforeEach(async () => {
  app = new FakeHatchlock();
  store = memoryPairingStore();
  injector = new FrameInjector();
  tab = { active: true, url: 'https://shop.example/checkout' };
  const bridge = new Bridge({ connect: app.connect, caller: app.caller, store, timeoutMs: 200 });
  controller = new Controller(bridge, { get: async () => tab }, injector, 'Chrome');
  app.addInstance(A, 'UNLOCKED', [
    { title: 'Shop', username: 'shop-user', password: 'pw-shop', host: 'shop.example', matchedHost: 'shop.example',
      match: 'exact', totp: '123456' },
    { title: 'IdP', username: 'idp-user', password: 'pw-idp', host: 'login.idp.example',
      matchedHost: 'login.idp.example', match: 'exact', totp: '654321' },
  ]);
  const { pairingId, key } = app.pair();
  store.current = { pairingId, key: await importPairingKey(new Uint8Array(key)) };
});

async function view(): Promise<Extract<View, { kind: 'ready' }>> {
  const v = (await controller.handle({ type: 'view', tabId: TAB })).view!;
  if (v.kind !== 'ready') throw new Error(v.kind);
  return v;
}

const IDP = frame({ frameId: 3, documentId: 'doc-idp', login: true, focused: true });
const SAME = frame({ frameId: 2, documentId: 'doc-same', origin: SHOP, login: true, focused: true });

describe('a login inside a frame of the top page\'s origin', () => {
  it('is offered with that origin\'s logins and filled into exactly the probed frame document, with one click', async () => {
    injector.list = [top(), SAME];
    const v = await view();
    expect(v.page?.origin).toBe(SHOP);
    expect(v.frameRefused).toBeUndefined();
    const [shop] = v.vaults.flatMap((x) => x.candidates);
    expect(shop?.title).toBe('Shop');
    expect((await controller.handle({ type: 'fill', instance: A, ref: shop!.ref, confirmed: false })).outcome)
      .toMatchObject({ kind: 'done', what: 'filled' });
    expect(injector.calls.map((c) => [c.target, c.origin, c.write])).toEqual([
      [{ tabId: TAB, frameId: 2, documentId: 'doc-same' }, SHOP, false],
      [{ tabId: TAB, frameId: 2, documentId: 'doc-same' }, SHOP, true],
    ]);
  });

  it('refuses when the top page moved to another origin (or the tab is no longer active)', async () => {
    injector.list = [top(), SAME];
    const [shop] = (await view()).vaults.flatMap((x) => x.candidates);
    tab = { active: true, url: 'https://evil.example/' };
    expect((await controller.handle({ type: 'fill', instance: A, ref: shop!.ref, confirmed: false })).outcome)
      .toEqual({ kind: 'failed', code: 'PAGE_CHANGED' });
    tab = { active: false, url: 'https://shop.example/checkout' };
    expect((await controller.handle({ type: 'fill', instance: A, ref: shop!.ref, confirmed: false })).outcome)
      .toEqual({ kind: 'failed', code: 'PAGE_CHANGED' });
    expect(app.requests.filter((r) => r.type === 'secret')).toEqual([]);
    expect(injector.calls).toEqual([]);
  });

  it('a frame that navigated between the lookup and the fill gets nothing (the script refuses first)', async () => {
    injector.list = [top(), SAME];
    const [shop] = (await view()).vaults.flatMap((x) => x.candidates);
    injector.result = { ok: false, reason: 'PAGE_CHANGED' };
    expect((await controller.handle({ type: 'fill', instance: A, ref: shop!.ref, confirmed: false })).outcome)
      .toEqual({ kind: 'failed', code: 'PAGE_CHANGED' });
    expect(app.requests.filter((r) => r.type === 'secret')).toEqual([]);
  });

  it('offers no cards or identities while a frame\'s login is offered (they stay with the top document)', async () => {
    injector.list = [top(), SAME];
    const v = await view();
    expect(v.formParts).toBeUndefined();
    expect(injector.looks).toBe(0);
    expect(app.requests.some((r) => r.type === 'items')).toBe(false);
  });

  it('saves from the frame for the page\'s origin', async () => {
    injector.list = [top(), SAME];
    await view();
    injector.result = { ok: true, username: true, password: true, code: false,
      values: { username: 'new-user', password: 'typed' } };
    expect((await controller.handle({ type: 'save', instance: A })).outcome?.kind).toBe('proposal');
    expect(app.requests.filter((r) => r.type === 'save').map((r) => r.host)).toEqual(['shop.example']);
    expect(injector.calls.at(-1)?.target.frameId).toBe(2);
  });
});

describe('a login inside a frame of another site', () => {
  it('is named, never offered: the top page\'s logins only, nothing looked up for the frame', async () => {
    injector.list = [top(), IDP];
    const v = await view();
    expect(v.page?.origin).toBe(SHOP);
    expect(v.frameRefused).toEqual({ reason: 'other-site', origin: 'https://login.idp.example' });
    expect(v.vaults.flatMap((x) => x.candidates).map((c) => c.title)).toEqual(['Shop']);
    expect(app.requests.some((r) => r.host === 'login.idp.example')).toBe(false);
  });

  it('is never filled, copied or coded into, even if a request claims a confirmation', async () => {
    injector.list = [top(), IDP];
    const [shop] = (await view()).vaults.flatMap((x) => x.candidates);
    // the frame's own logins were never listed: any ref of them is unknown here
    for (const request of [
      { type: 'fill', instance: A, ref: 'idp-ref', confirmed: true },
      { type: 'fill-code', instance: A, ref: 'idp-ref' },
      { type: 'copy', instance: A, ref: 'idp-ref', what: 'password', confirmed: true },
    ] as const) {
      expect((await controller.handle(request)).outcome).toEqual({ kind: 'failed', code: 'NOT_FOUND' });
    }
    // a confirmed fill of the page's own login goes into the top document, never into the frame
    await controller.handle({ type: 'fill', instance: A, ref: shop!.ref, confirmed: true });
    await controller.handle({ type: 'fill-code', instance: A, ref: shop!.ref });
    expect(injector.calls.length).toBeGreaterThan(0);
    expect(injector.calls.every((c) => c.target.frameId === 0 && c.origin === SHOP)).toBe(true);
    expect(app.requests.filter((r) => r.type === 'secret' || r.type === 'copy')
      .every((r) => r.host === 'shop.example')).toBe(true);
  });

  it('a frame of another site that takes the focus never takes over a top page with a password field', async () => {
    injector.list = [top({ login: true }), IDP];
    const v = await view();
    expect(v.frameRefused).toBeUndefined();
    expect(v.page?.origin).toBe(SHOP);
  });
});

describe('frames that are never filled', () => {
  it('a sandboxed frame (opaque origin) gets nothing: the top page\'s logins and a notice', async () => {
    injector.list = [top(), frame({ frameId: 3, origin: 'null', login: true, focused: true })];
    const v = await view();
    expect(v.page?.origin).toBe(SHOP);
    expect(v.frameRefused).toEqual({ reason: 'sandboxed' });
    expect(app.requests.filter((r) => r.type === 'candidates').map((r) => r.host)).toEqual(['shop.example']);
    const [shop] = v.vaults.flatMap((x) => x.candidates);
    await controller.handle({ type: 'fill', instance: A, ref: shop!.ref, confirmed: false });
    expect(injector.calls.every((c) => c.target.frameId === 0)).toBe(true);
  });

  it('an <iframe sandbox>, about:srcdoc, data: and blob: documents, and a nested frame are refused', async () => {
    for (const refused of [frame({ frameId: 3, origin: SHOP, own: false, login: true }),
      frame({ frameId: 3, origin: SHOP, child: false, login: true })]) {
      injector.list = [top(), refused];
      expect(await view()).toMatchObject({ page: { origin: SHOP }, frameRefused: { reason: 'sandboxed' } });
    }
  });

  it('without access to the frames, only the top document', async () => {
    injector.framesFail = true;
    const v = await view();
    expect(v.page?.origin).toBe(SHOP);
    expect(v.frameRefused).toBeUndefined();
  });

  it('a sandboxed top document stays refused, whatever its frames say', async () => {
    injector.topOrigin = 'null';
    injector.list = [top({ origin: 'null' }), SAME];
    const v = await view();
    expect(v.pageProblem).toBe('origin-mismatch');
    expect(app.requests).toEqual([]);
  });
});

describe('frameTabUrl: the address a login frame of another site is opened at', () => {
  const IDP_ORIGIN = 'https://login.idp.example';

  it('keeps only the origin and the path of an http or https address of exactly the frame\'s origin', () => {
    expect(frameTabUrl('https://login.idp.example/embed', IDP_ORIGIN)).toBe('https://login.idp.example/embed');
    expect(frameTabUrl('https://login.idp.example/', IDP_ORIGIN)).toBe('https://login.idp.example/');
    expect(frameTabUrl('http://intranet.example:8080/sso', 'http://intranet.example:8080'))
      .toBe('http://intranet.example:8080/sso');
    expect(frameTabUrl('https://xn--bcher-kva.example/login', 'https://xn--bcher-kva.example'))
      .toBe('https://xn--bcher-kva.example/login');
  });

  it('drops query and fragment (tokens, state) even if a renderer reports them', () => {
    expect(frameTabUrl('https://login.idp.example/authorize?client_id=shop&state=s3cr3t#code=abc', IDP_ORIGIN))
      .toBe('https://login.idp.example/authorize');
  });

  it('never with credentials, another origin, an opaque origin or a non-web origin', () => {
    expect(frameTabUrl('https://user:pass@login.idp.example/embed', IDP_ORIGIN)).toBeNull();
    expect(frameTabUrl('https://user@login.idp.example/embed', IDP_ORIGIN)).toBeNull();
    expect(frameTabUrl('https://evil.example/embed', IDP_ORIGIN)).toBeNull();
    expect(frameTabUrl('http://login.idp.example/embed', IDP_ORIGIN)).toBeNull();
    expect(frameTabUrl('https://login.idp.example:8443/embed', IDP_ORIGIN)).toBeNull();
    expect(frameTabUrl('https://login.idp.example/embed', 'null')).toBeNull();
    expect(frameTabUrl('https://login.idp.example/embed', 'https://login.idp.example/')).toBeNull();
    expect(frameTabUrl('chrome-extension://abc/page.html', 'chrome-extension://abc')).toBeNull();
    expect(frameTabUrl(null, IDP_ORIGIN)).toBeNull();
    expect(frameTabUrl('', IDP_ORIGIN)).toBeNull();
    expect(frameTabUrl('not a url', IDP_ORIGIN)).toBeNull();
  });

  it('never for opaque, about:, data:, blob:, javascript: or file: addresses', () => {
    for (const address of ['about:blank', 'about:srcdoc', 'data:text/html,<form></form>',
      'blob:https://login.idp.example/6f1c1e5e-1111-4222-8333-944444444444', 'javascript:alert(1)',
      'file:///etc/passwd', 'ftp://login.idp.example/', 'view-source:https://login.idp.example/']) {
      expect(frameTabUrl(address, IDP_ORIGIN), address).toBeNull();
    }
  });
});

describe('a login frame of another site: Open <host> in a new tab', () => {
  let created: { url: string; openerTabId: number; active: boolean }[];
  let createFails: boolean;

  function withTabs(tabs: TabsApi): void {
    const bridge = new Bridge({ connect: app.connect, caller: app.caller, store, timeoutMs: 200 });
    controller = new Controller(bridge, tabs, injector, 'Chrome');
  }

  beforeEach(() => {
    created = [];
    createFails = false;
    withTabs({ get: async () => tab, async create(properties) {
      if (createFails) throw new Error('no tab');
      created.push({ ...properties });
      return {};
    } });
  });

  const OPENABLE = { ...IDP, address: 'https://login.idp.example/embed' };

  it('is offered for an http or https frame; the address stays in the background', async () => {
    injector.list = [top(), OPENABLE];
    const v = await view();
    expect(v.frameRefused).toEqual({ reason: 'other-site', origin: 'https://login.idp.example', openable: true });
    expect(JSON.stringify(v)).not.toContain('/embed');
    expect(app.requests.some((r) => r.host === 'login.idp.example')).toBe(false);
  });

  it('opens exactly the frame\'s address next to the tab, active, on the request; nothing is filled', async () => {
    injector.list = [top(), OPENABLE];
    await view();
    expect(created).toEqual([]); // nothing opens before the click
    expect((await controller.handle({ type: 'open-frame-tab' })).outcome).toEqual({ kind: 'done', what: 'tab-opened' });
    expect(created).toEqual([{ url: 'https://login.idp.example/embed', openerTabId: TAB, active: true }]);
    expect(injector.calls).toEqual([]);
    expect(app.requests.filter((r) => r.type === 'secret')).toEqual([]);
  });

  it('opens only origin and path, even if the probe reported a query or a fragment', async () => {
    injector.list = [top(), { ...IDP, address: 'https://login.idp.example/authorize?state=s3cr3t#t=1' }];
    await view();
    await controller.handle({ type: 'open-frame-tab' });
    expect(created.map((c) => c.url)).toEqual(['https://login.idp.example/authorize']);
  });

  it('never for a frame whose address is opaque, about:, data:, blob: or of another origin', async () => {
    for (const address of [null, 'about:blank', 'about:srcdoc', 'data:text/html,x', 'javascript:alert(1)',
      'blob:https://login.idp.example/6f1c1e5e-1111-4222-8333-944444444444', 'https://evil.example/embed']) {
      injector.list = [top(), { ...IDP, address }];
      const v = await view();
      expect(v.frameRefused, String(address)).toEqual({ reason: 'other-site', origin: 'https://login.idp.example' });
      expect((await controller.handle({ type: 'open-frame-tab' })).outcome)
        .toEqual({ kind: 'failed', code: 'NOT_FOUND' });
    }
    // an opaque (sandboxed) frame is refused as such, whatever address it claims
    injector.list = [top(), { ...IDP, origin: 'null', address: 'https://login.idp.example/embed' }];
    expect((await view()).frameRefused).toEqual({ reason: 'sandboxed' });
    expect((await controller.handle({ type: 'open-frame-tab' })).outcome).toEqual({ kind: 'failed', code: 'NOT_FOUND' });
    expect(created).toEqual([]);
  });

  it('nothing for a frame of the page\'s own origin, or without a view', async () => {
    expect((await controller.handle({ type: 'open-frame-tab' })).outcome).toEqual({ kind: 'failed', code: 'NOT_FOUND' });
    injector.list = [top(), { ...SAME, address: 'https://shop.example/frame' }];
    expect((await view()).frameRefused).toBeUndefined();
    expect((await controller.handle({ type: 'open-frame-tab' })).outcome).toEqual({ kind: 'failed', code: 'NOT_FOUND' });
    expect(created).toEqual([]);
  });

  it('refuses when the top page moved on or the tab is no longer active', async () => {
    injector.list = [top(), OPENABLE];
    await view();
    tab = { active: true, url: 'https://evil.example/' };
    expect((await controller.handle({ type: 'open-frame-tab' })).outcome)
      .toEqual({ kind: 'failed', code: 'PAGE_CHANGED' });
    tab = { active: false, url: 'https://shop.example/checkout' };
    expect((await controller.handle({ type: 'open-frame-tab' })).outcome)
      .toEqual({ kind: 'failed', code: 'PAGE_CHANGED' });
    expect(created).toEqual([]);
  });

  it('says so when the browser does not open the tab', async () => {
    injector.list = [top(), OPENABLE];
    await view();
    createFails = true;
    expect((await controller.handle({ type: 'open-frame-tab' })).outcome)
      .toEqual({ kind: 'failed', code: 'TAB_NOT_OPENED' });
  });

  it('without tabs.create (another UI\'s tabs API) nothing is offered', async () => {
    withTabs({ get: async () => tab });
    injector.list = [top(), OPENABLE];
    expect((await view()).frameRefused).toEqual({ reason: 'other-site', origin: 'https://login.idp.example' });
    expect((await controller.handle({ type: 'open-frame-tab' })).outcome).toEqual({ kind: 'failed', code: 'NOT_FOUND' });
  });
});
