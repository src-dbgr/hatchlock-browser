import { beforeEach, describe, expect, it } from 'vitest';
import { Controller, type InjectTarget, type Injector, type TabInfo } from '../src/background/controller';
import { Bridge } from '../src/bridge/bridge';
import { importPairingKey } from '../src/bridge/crypto';
import { memoryPairingStore } from '../src/bridge/pairing-store';
import type { FillMode, FillResult } from '../src/page/inject';
import type { CandidateView, View } from '../src/shared/messages';
import { DEFAULT_SETTINGS, type Settings } from '../src/shared/settings';
import { FakeHatchlock } from './fake-hatchlock';

const A = '0123456789abcdef';
const TAB = 7;

interface FillCall {
  target: InjectTarget;
  origin: string;
  mode: FillMode;
  write: boolean;
  first: string;
  second: string;
}

class FakeInjector implements Injector {
  origin: string | null = 'https://example.com';
  result: FillResult = { ok: true, username: true, password: true, code: false };
  calls: FillCall[] = [];

  async probe(tabId: number) {
    return this.origin === null ? null : { origin: this.origin, target: { tabId, frameId: 0, documentId: 'doc-1' } };
  }

  async fill(target: InjectTarget, origin: string, mode: FillMode, write: boolean, first: string, second: string) {
    this.calls.push({ target, origin, mode, write, first, second });
    return this.result;
  }
}

let app: FakeHatchlock;
let store: ReturnType<typeof memoryPairingStore>;
let injector: FakeInjector;
let tab: TabInfo;
let controller: Controller;
let settings: Settings;
let settingsReads: number;

beforeEach(() => {
  app = new FakeHatchlock();
  store = memoryPairingStore();
  injector = new FakeInjector();
  tab = { active: true, url: 'https://example.com/login?next=/secret#x' };
  const bridge = new Bridge({ connect: app.connect, caller: app.caller, store, timeoutMs: 200 });
  settings = DEFAULT_SETTINGS;
  settingsReads = 0;
  controller = new Controller(bridge, { get: async () => tab }, injector, 'Chrome', async () => {
    settingsReads += 1;
    return settings;
  });
});

async function pair(): Promise<void> {
  const { pairingId, key } = app.pair();
  store.current = { pairingId, key: await importPairingKey(new Uint8Array(key)) };
}

function withLogins(): void {
  app.addInstance(A, 'UNLOCKED', [
    { title: 'Example', username: 'ann', password: 'pw-ann', host: 'example.com', matchedHost: 'example.com',
      match: 'exact', totp: '654321' },
    { title: 'Accounts', username: 'bob', password: 'pw-bob', host: 'example.com', matchedHost: 'accounts.example.com',
      match: 'site' },
  ]);
}

async function view(): Promise<View> {
  return (await controller.handle({ type: 'view', tabId: TAB })).view!;
}

async function ready(): Promise<CandidateView[]> {
  const v = await view();
  if (v.kind !== 'ready') throw new Error(v.kind);
  return v.vaults.flatMap((vault) => vault.candidates);
}

describe('view', () => {
  it('walks the states: no host, not running, locked, unpaired, revoked, ready', async () => {
    app.connectError = 'Specified native messaging host not found.';
    expect(await view()).toEqual({ kind: 'no-host' });
    app.connectError = null;
    expect(await view()).toEqual({ kind: 'not-running' });
    app.addInstance(A, 'LOCKED');
    expect(await view()).toEqual({ kind: 'locked' });
    app.instances.get(A)!.state = 'UNLOCKED';
    expect(await view()).toEqual({ kind: 'unpaired' });
    await pair();
    app.pairings.clear();
    expect(await view()).toEqual({ kind: 'revoked' });
  });

  it('shows revoked, not the failed lookup, when the app removed the pairing during a session', async () => {
    withLogins();
    await pair();
    expect((await view()).kind).toBe('ready');
    app.pairings.clear();
    app.dropSessions(); // the app forgets the session: NO_SESSION
    expect(await view()).toEqual({ kind: 'revoked' });
    await pair();
    expect((await view()).kind).toBe('ready');
    app.pairings.clear(); // the app still knows the session: UNPAIRED at the next request
    expect(await view()).toEqual({ kind: 'revoked' });
  });

  it('shows locked when the vault locked during a session', async () => {
    withLogins();
    await pair();
    expect((await view()).kind).toBe('ready');
    app.lock(A);
    expect(await view()).toEqual({ kind: 'locked' });
  });

  it('reconnects once and lists the logins when the app forgot a session (restart of the session)', async () => {
    withLogins();
    await pair();
    expect((await view()).kind).toBe('ready');
    app.dropSessions();
    const before = app.sessionsOpened;
    const v = await view();
    expect(app.sessionsOpened - before).toBe(1);
    expect(v).toMatchObject({ kind: 'ready' });
  });

  it('sends only the origin of the tab\'s URL, checked against the probe', async () => {
    withLogins();
    await pair();
    const v = await view();
    expect(v).toMatchObject({ kind: 'ready', pageProblem: null,
      page: { origin: 'https://example.com', scheme: 'https', host: 'example.com', port: 443 } });
    expect(app.requests).toEqual([{ type: 'candidates', scheme: 'https', host: 'example.com', port: 443 }]);
  });

  it('passes the app\'s lookalike of a page without logins on to the popup', async () => {
    withLogins();
    app.instances.get(A)!.lookalikes = { 'examp1e.com': { host: 'example.com', kind: 'strong' } };
    await pair();
    tab = { active: true, url: 'https://examp1e.com/login' };
    injector.origin = 'https://examp1e.com';
    const v = await view();
    expect(v).toMatchObject({ kind: 'ready', vaults: [{ candidates: [],
      lookalike: { host: 'example.com', kind: 'strong' } }] });
    tab = { active: true, url: 'https://example.com/login' };
    injector.origin = 'https://example.com';
    expect(await view()).toMatchObject({ kind: 'ready', vaults: [{ lookalike: null }] });
  });

  it('asks nothing for a sandboxed document (self.origin "null") or a non-web page', async () => {
    withLogins();
    await pair();
    injector.origin = 'null';
    expect(await view()).toMatchObject({ kind: 'ready', pageProblem: 'origin-mismatch', vaults: [] });
    tab = { active: true, url: 'chrome://settings' };
    expect(await view()).toMatchObject({ kind: 'ready', pageProblem: 'unsupported', page: null });
    tab = { active: true, url: 'file:///etc/passwd' };
    expect(await view()).toMatchObject({ kind: 'ready', pageProblem: 'unsupported' });
    expect(app.requests).toEqual([]);
  });

  it('shows the pairing while one is pending', async () => {
    app.addInstance(A, 'UNLOCKED');
    expect(await view()).toEqual({ kind: 'unpaired' });
    const response = await controller.handle({ type: 'pair-begin' });
    expect(response.view).toEqual({ kind: 'pairing', expires: '2026-12-10T10:02:00Z', attemptsLeft: 3 });
    expect(app.lastPairBegin).toMatchObject({ browser: 'Chrome', label: 'Chrome' });
    const wrong = await controller.handle({ type: 'pair-confirm', code: '111111' });
    expect(wrong.outcome).toEqual({ kind: 'failed', code: 'WRONG_CODE', attemptsLeft: 2 });
    await controller.handle({ type: 'view', tabId: TAB });
    const right = await controller.handle({ type: 'pair-confirm', code: '482913' });
    expect(right.view?.kind).toBe('ready');
  });
});

describe('fill', () => {
  beforeEach(async () => {
    withLogins();
    await pair();
  });

  it('checks the form, then asks for username and password, and fills into the probed document', async () => {
    const [exact] = await ready();
    const outcome = (await controller.handle({ type: 'fill', instance: A, ref: exact!.ref, confirmed: false })).outcome;
    expect(outcome).toEqual({ kind: 'done', what: 'filled' });
    expect(injector.calls.map((c) => [c.mode, c.write, c.first, c.second])).toEqual([
      ['login', false, '', ''], ['login', true, 'ann', 'pw-ann']]);
    expect(injector.calls[1]?.target).toEqual({ tabId: TAB, frameId: 0, documentId: 'doc-1' });
    expect(injector.calls[1]?.origin).toBe('https://example.com');
  });

  it('needs the confirmation for a site match', async () => {
    const site = (await ready()).find((c) => c.match === 'site')!;
    const refused = await controller.handle({ type: 'fill', instance: A, ref: site.ref, confirmed: false });
    expect(refused.outcome).toEqual({ kind: 'failed', code: 'CONFIRM_SITE' });
    expect(injector.calls).toEqual([]);
    expect(app.requests.filter((r) => r.type === 'secret')).toEqual([]);
    const done = await controller.handle({ type: 'fill', instance: A, ref: site.ref, confirmed: true });
    expect(done.outcome).toEqual({ kind: 'done', what: 'filled' });
  });

  it('asks for no secret when the page has no usable form', async () => {
    const [exact] = await ready();
    injector.result = { ok: false, reason: 'FORM_HIDDEN' };
    const outcome = (await controller.handle({ type: 'fill', instance: A, ref: exact!.ref, confirmed: false })).outcome;
    expect(outcome).toEqual({ kind: 'failed', code: 'FORM_HIDDEN' });
    expect(app.requests.filter((r) => r.type === 'secret')).toEqual([]);
  });

  it('asks only for the fields the page has', async () => {
    const [exact] = await ready();
    injector.result = { ok: true, username: false, password: true, code: false };
    await controller.handle({ type: 'fill', instance: A, ref: exact!.ref, confirmed: false });
    expect(app.requests.filter((r) => r.type === 'secret').map((r) => r.what)).toEqual(['password']);
  });

  it('refuses when the tab moved to another origin', async () => {
    const [exact] = await ready();
    tab = { active: true, url: 'https://evil.example/login' };
    const outcome = (await controller.handle({ type: 'fill', instance: A, ref: exact!.ref, confirmed: false })).outcome;
    expect(outcome).toEqual({ kind: 'failed', code: 'PAGE_CHANGED' });
    expect(app.requests.filter((r) => r.type === 'secret')).toEqual([]);
  });

  it('refuses a ref it did not list', async () => {
    await ready();
    const outcome = (await controller.handle({ type: 'fill', instance: A, ref: 'made-up', confirmed: true })).outcome;
    expect(outcome).toEqual({ kind: 'failed', code: 'NOT_FOUND' });
  });

  it('passes CONFIRM_IN_APP and REPROMPT on and writes nothing', async () => {
    const [exact] = await ready();
    app.instances.get(A)!.secretError = 'CONFIRM_IN_APP';
    expect((await controller.handle({ type: 'fill', instance: A, ref: exact!.ref, confirmed: false })).outcome)
      .toEqual({ kind: 'failed', code: 'CONFIRM_IN_APP' });
    app.instances.get(A)!.secretError = 'REPROMPT';
    expect((await controller.handle({ type: 'fill', instance: A, ref: exact!.ref, confirmed: false })).outcome)
      .toEqual({ kind: 'failed', code: 'REPROMPT' });
    expect(injector.calls.filter((c) => c.write)).toEqual([]);
  });

  it('fills a code and copies a code through the app', async () => {
    const [exact] = await ready();
    injector.result = { ok: true, username: false, password: false, code: true };
    expect((await controller.handle({ type: 'fill-code', instance: A, ref: exact!.ref })).outcome)
      .toEqual({ kind: 'done', what: 'filled' });
    expect(injector.calls.at(-1)).toMatchObject({ mode: 'code', write: true, first: '654321' });
    expect((await controller.handle({ type: 'copy-code', instance: A, ref: exact!.ref })).outcome)
      .toEqual({ kind: 'done', what: 'copied' });
    expect(app.copied).toEqual(['654321']);
  });

  it('disconnects', async () => {
    await ready();
    expect((await controller.handle({ type: 'disconnect' })).outcome).toEqual({ kind: 'done', what: 'disconnected' });
    expect(store.current).toBeNull();
    expect(await view()).toEqual({ kind: 'unpaired' });
  });
});

describe('the switches of the options page', () => {
  beforeEach(async () => {
    withLogins();
    await pair();
  });

  it('fill logins off: refuses with FILL_LOGINS_OFF before touching the page or asking for a secret', async () => {
    const [exact] = await ready();
    settings = { ...DEFAULT_SETTINGS, fillLogins: false };
    const outcome = (await controller.handle({ type: 'fill', instance: A, ref: exact!.ref, confirmed: true })).outcome;
    expect(outcome).toEqual({ kind: 'failed', code: 'FILL_LOGINS_OFF' });
    expect(injector.calls).toEqual([]);
    expect(app.requests.filter((r) => r.type === 'secret')).toEqual([]);
    // codes are a switch of their own
    injector.result = { ok: true, username: false, password: false, code: true };
    expect((await controller.handle({ type: 'fill-code', instance: A, ref: exact!.ref })).outcome)
      .toEqual({ kind: 'done', what: 'filled' });
  });

  it('fill codes off: refuses with FILL_CODES_OFF; logins and Copy code still work', async () => {
    const [exact] = await ready();
    settings = { ...DEFAULT_SETTINGS, fillCodes: false };
    expect((await controller.handle({ type: 'fill-code', instance: A, ref: exact!.ref })).outcome)
      .toEqual({ kind: 'failed', code: 'FILL_CODES_OFF' });
    expect(injector.calls).toEqual([]);
    expect(app.requests.filter((r) => r.type === 'secret')).toEqual([]);
    expect((await controller.handle({ type: 'fill', instance: A, ref: exact!.ref, confirmed: false })).outcome)
      .toEqual({ kind: 'done', what: 'filled' });
    expect((await controller.handle({ type: 'copy-code', instance: A, ref: exact!.ref })).outcome)
      .toEqual({ kind: 'done', what: 'copied' });
  });

  it('reads the settings for every click, so a change applies to the next one', async () => {
    const [exact] = await ready();
    settings = { ...DEFAULT_SETTINGS, fillLogins: false };
    expect((await controller.handle({ type: 'fill', instance: A, ref: exact!.ref, confirmed: false })).outcome)
      .toEqual({ kind: 'failed', code: 'FILL_LOGINS_OFF' });
    settings = DEFAULT_SETTINGS;
    expect((await controller.handle({ type: 'fill', instance: A, ref: exact!.ref, confirmed: false })).outcome)
      .toEqual({ kind: 'done', what: 'filled' });
    expect(settingsReads).toBe(2);
  });
});
