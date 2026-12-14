// Logins inside frames (concept 6.6): which frame the view offers, that its logins are those of the frame's own
// origin (never the top page's), that a click acts only on that document while the top page is still there, and that
// sandboxed frames and opaque origins are never offered or filled.
import { beforeEach, describe, expect, it } from 'vitest';
import { Controller, chooseFrame, frameFillable, type InjectTarget, type Injector, type ProbedFrame,
  type TabInfo } from '../src/background/controller';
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
    v2: true, target: { tabId: TAB, frameId, documentId: documentId ?? `doc-${frameId}` }, ...rest };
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
  topOrigin = 'https://shop.example';
  list: ProbedFrame[] = [];
  framesFail = false;
  /** What the top document answers to "do you hold a sandboxed frame?" (null: no answer, the call fails). */
  sandboxed: boolean | null = false;
  sandboxChecks = 0;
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

  async topSandboxed(target: InjectTarget): Promise<boolean> {
    expect(target).toEqual({ tabId: TAB, frameId: 0, documentId: 'doc-top' });
    this.sandboxChecks += 1;
    if (this.sandboxed === null) {
      throw new Error('no answer');
    }
    return this.sandboxed;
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
      match: 'exact' },
    { title: 'IdP', username: 'idp-user', password: 'pw-idp', host: 'login.idp.example',
      matchedHost: 'login.idp.example', match: 'exact' },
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

describe('a login inside a cross-origin frame', () => {
  it('looks up the frame\'s own origin, never the top page\'s, and names the top page', async () => {
    injector.list = [top(), IDP];
    const v = await view();
    expect(v.page).toEqual({ origin: 'https://login.idp.example', scheme: 'https', host: 'login.idp.example',
      port: 443 });
    expect(v.frame).toEqual({ top: { origin: 'https://shop.example', scheme: 'https', host: 'shop.example',
      port: 443 } });
    expect(v.codeOffer).toBeUndefined();
    expect(v.vaults.flatMap((x) => x.candidates).map((c) => c.title)).toEqual(['IdP']);
    expect(app.requests.filter((r) => r.type === 'candidates')).toEqual([{ type: 'candidates', scheme: 'https',
      host: 'login.idp.example', port: 443 }]);
  });

  it('needs the popup\'s confirmation naming both hosts, then fills exactly the probed frame document', async () => {
    injector.list = [top(), IDP];
    const [idp] = (await view()).vaults.flatMap((x) => x.candidates);
    expect((await controller.handle({ type: 'fill', instance: A, ref: idp!.ref, confirmed: false })).outcome)
      .toEqual({ kind: 'failed', code: 'CONFIRM_FRAME' });
    expect(injector.calls).toEqual([]);
    expect(app.requests.filter((r) => r.type === 'secret')).toEqual([]);
    const outcome = (await controller.handle({ type: 'fill', instance: A, ref: idp!.ref, confirmed: true })).outcome;
    expect(outcome).toEqual({ kind: 'done', what: 'filled' });
    expect(injector.calls.map((c) => [c.target, c.origin, c.write, c.first, c.second])).toEqual([
      [{ tabId: TAB, frameId: 3, documentId: 'doc-idp', crossOrigin: true }, 'https://login.idp.example', false, '', ''],
      [{ tabId: TAB, frameId: 3, documentId: 'doc-idp', crossOrigin: true }, 'https://login.idp.example', true, 'idp-user', 'pw-idp'],
    ]);
    const secrets = app.requests.filter((r) => r.type === 'secret');
    expect(secrets.length).toBe(2);
    expect(secrets.every((r) => r.host === 'login.idp.example' && r.scheme === 'https' && r.port === 443)).toBe(true);
    // the top document was asked again before the check and before the write
    expect(injector.sandboxChecks).toBe(3);
  });

  it('a one-time code into the frame also needs the confirmation', async () => {
    app.instances.get(A)!.logins[1]!.totp = '123456';
    injector.list = [top(), IDP];
    const [idp] = (await view()).vaults.flatMap((x) => x.candidates);
    expect((await controller.handle({ type: 'fill-code', instance: A, ref: idp!.ref })).outcome)
      .toEqual({ kind: 'failed', code: 'CONFIRM_FRAME' });
    expect(app.requests.filter((r) => r.type === 'secret')).toEqual([]);
    expect((await controller.handle({ type: 'fill-code', instance: A, ref: idp!.ref, confirmed: true })).outcome)
      .toEqual({ kind: 'done', what: 'filled' });
  });

  it('a sandboxed frame appearing in the top document after the lookup: nothing is filled', async () => {
    injector.list = [top(), IDP];
    const [idp] = (await view()).vaults.flatMap((x) => x.candidates);
    injector.sandboxed = true;
    expect((await controller.handle({ type: 'fill', instance: A, ref: idp!.ref, confirmed: true })).outcome)
      .toEqual({ kind: 'failed', code: 'FRAME_REFUSED' });
    expect(injector.calls).toEqual([]);
    expect(app.requests.filter((r) => r.type === 'secret')).toEqual([]);
  });

  it('no picker, no save and no generate inside a frame of another origin', async () => {
    injector.list = [top(), IDP];
    await view();
    for (const request of [{ type: 'pick', instance: A }, { type: 'save', instance: A },
      { type: 'generate-prepare' }] as const) {
      expect((await controller.handle(request)).outcome).toEqual({ kind: 'failed', code: 'FRAME_CROSS_ORIGIN' });
    }
    expect(app.requests.some((r) => r.type === 'pick' || r.type === 'save')).toBe(false);
    expect(injector.calls).toEqual([]);
  });

  it('refuses when the top page moved to another origin (or the tab is no longer active)', async () => {
    injector.list = [top(), IDP];
    const [idp] = (await view()).vaults.flatMap((x) => x.candidates);
    tab = { active: true, url: 'https://evil.example/' };
    expect((await controller.handle({ type: 'fill', instance: A, ref: idp!.ref, confirmed: false })).outcome)
      .toEqual({ kind: 'failed', code: 'PAGE_CHANGED' });
    tab = { active: false, url: 'https://shop.example/checkout' };
    expect((await controller.handle({ type: 'fill', instance: A, ref: idp!.ref, confirmed: true })).outcome)
      .toEqual({ kind: 'failed', code: 'PAGE_CHANGED' });
    expect(app.requests.filter((r) => r.type === 'secret')).toEqual([]);
    expect(injector.calls).toEqual([]);
  });

  it('a frame that navigated between the lookup and the fill gets nothing (the script refuses first)', async () => {
    injector.list = [top(), IDP];
    const [idp] = (await view()).vaults.flatMap((x) => x.candidates);
    injector.result = { ok: false, reason: 'PAGE_CHANGED' };
    expect((await controller.handle({ type: 'fill', instance: A, ref: idp!.ref, confirmed: true })).outcome)
      .toEqual({ kind: 'failed', code: 'PAGE_CHANGED' });
    expect(app.requests.filter((r) => r.type === 'secret')).toEqual([]);
  });

  it('a frame of the top page\'s origin: its logins with one click, also without IntersectionObserver v2', async () => {
    injector.list = [top(), frame({ frameId: 2, origin: 'https://shop.example', login: true, v2: false })];
    const v = await view();
    expect(v.page?.origin).toBe('https://shop.example');
    expect(v.frame?.top.origin).toBe('https://shop.example');
    const [shop] = v.vaults.flatMap((x) => x.candidates);
    expect(shop?.title).toBe('Shop');
    expect((await controller.handle({ type: 'fill', instance: A, ref: shop!.ref, confirmed: false })).outcome)
      .toEqual({ kind: 'done', what: 'filled' });
    expect(injector.calls.at(-1)?.target).toEqual({ tabId: TAB, frameId: 2, documentId: 'doc-2' });
    expect(injector.sandboxChecks).toBe(0);
  });

  it('offers no cards or identities while a frame\'s login is offered (they stay with the top document)', async () => {
    injector.list = [top(), IDP];
    const v = await view();
    expect(v.formParts).toBeUndefined();
    expect(injector.looks).toBe(0);
    expect(app.requests.some((r) => r.type === 'items')).toBe(false);
  });

  it('saves for a frame\'s own origin (a frame of the top page\'s origin)', async () => {
    app.instances.get(A)!.logins.push({ title: 'Login', username: 'x', password: 'y', host: 'login.shop.example',
      matchedHost: 'login.shop.example', match: 'exact' });
    tab = { active: true, url: 'https://login.shop.example/' };
    injector.topOrigin = 'https://login.shop.example';
    injector.list = [top({ origin: 'https://login.shop.example' }),
      frame({ frameId: 3, origin: 'https://login.shop.example', login: true })];
    await view();
    injector.result = { ok: true, username: true, password: true, code: false,
      values: { username: 'new-user', password: 'typed' } };
    const outcome = (await controller.handle({ type: 'save', instance: A })).outcome;
    expect(outcome?.kind).toBe('proposal');
    expect(app.requests.filter((r) => r.type === 'save').map((r) => r.host)).toEqual(['login.shop.example']);
    expect(injector.calls.at(-1)?.target.frameId).toBe(3);
  });
});

describe('frames that are never filled', () => {
  it('a sandboxed frame (opaque origin) gets nothing: the top page\'s logins and a notice', async () => {
    injector.list = [top(), frame({ frameId: 3, origin: 'null', login: true, focused: true })];
    const v = await view();
    expect(v.page?.origin).toBe('https://shop.example');
    expect(v.frame).toBeUndefined();
    expect(v.frameRefused).toBe('sandboxed');
    expect(app.requests.filter((r) => r.type === 'candidates').map((r) => r.host)).toEqual(['shop.example']);
    const [shop] = v.vaults.flatMap((x) => x.candidates);
    await controller.handle({ type: 'fill', instance: A, ref: shop!.ref, confirmed: false });
    expect(injector.calls.every((c) => c.target.frameId === 0)).toBe(true);
  });

  it('an <iframe sandbox> keeping its origin, about:srcdoc, data: and blob: documents are refused', async () => {
    injector.list = [top(), frame({ frameId: 3, own: false, login: true })];
    expect(await view()).toMatchObject({ page: { origin: 'https://shop.example' }, frameRefused: 'sandboxed' });
    expect(app.requests.some((r) => r.host === 'login.idp.example')).toBe(false);
  });

  it('a frame of another origin while the top document holds a sandboxed frame (or cannot tell)', async () => {
    injector.list = [top(), IDP];
    injector.sandboxed = true;
    expect(await view()).toMatchObject({ page: { origin: 'https://shop.example' }, frameRefused: 'sandboxed' });
    injector.sandboxed = null;
    expect(await view()).toMatchObject({ page: { origin: 'https://shop.example' }, frameRefused: 'sandboxed' });
    expect(app.requests.some((r) => r.host === 'login.idp.example')).toBe(false);
  });

  it('a frame nested in another frame', async () => {
    injector.list = [top(), frame({ frameId: 3, login: true, child: false })];
    expect(await view()).toMatchObject({ page: { origin: 'https://shop.example' }, frameRefused: 'sandboxed' });
  });

  it('a frame of another origin where the browser has no IntersectionObserver v2 (Firefox)', async () => {
    injector.list = [top(), { ...IDP, v2: false }];
    const v = await view();
    expect(v).toMatchObject({ page: { origin: 'https://shop.example' }, frameRefused: 'unchecked' });
    expect(v.frame).toBeUndefined();
    expect(app.requests.some((r) => r.host === 'login.idp.example')).toBe(false);
  });

  it('without access to the frames, only the top document', async () => {
    injector.framesFail = true;
    const v = await view();
    expect(v.page?.origin).toBe('https://shop.example');
    expect(v.frame).toBeUndefined();
    expect(v.frameRefused).toBeUndefined();
  });

  it('a sandboxed top document stays refused, whatever its frames say', async () => {
    injector.topOrigin = 'null';
    injector.list = [top({ origin: 'null' }), IDP];
    const v = await view();
    expect(v.pageProblem).toBe('origin-mismatch');
    expect(app.requests).toEqual([]);
  });
});
