import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Controller, type InjectTarget, type Injector, type TabInfo } from '../src/background/controller';
import { PanelGate, route } from '../src/background/panel';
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
  values?: Readonly<Record<string, string>>;
}

class FakeInjector implements Injector {
  origin: string | null = 'https://example.com';
  result: FillResult = { ok: true, username: true, password: true, code: false };
  calls: FillCall[] = [];
  /** What the page's `forms` check finds (it writes nothing; counted in `looks`, not in `calls`). */
  forms = { card: false, identity: false, cardParts: [], identityParts: [] };
  looks = 0;

  async probe(tabId: number) {
    return this.origin === null ? null : { origin: this.origin, target: { tabId, frameId: 0, documentId: 'doc-1' } };
  }

  async fill(target: InjectTarget, origin: string, mode: FillMode, write: boolean, first: string, second: string,
    values?: Readonly<Record<string, string>>): Promise<FillResult | null> {
    if (mode === 'forms') {
      this.looks += 1;
      return { ok: true, username: false, password: false, code: false, forms: this.forms };
    }
    this.calls.push({ target, origin, mode, write, first, second, ...(values === undefined ? {} : { values }) });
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
    app.connectError = 'Native host has exited.';
    expect(await view()).toEqual({ kind: 'host-failed' });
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

  it('without a grant for the tab (no URL given): no-grant, nothing probed, nothing asked of the app', async () => {
    withLogins();
    await pair();
    const probe = vi.spyOn(injector, 'probe');
    tab = { active: true };
    expect(await view()).toMatchObject({ kind: 'ready', pageProblem: 'no-grant', page: null, vaults: [] });
    // a tab that is not the active one is never shown, granted or not
    tab = { active: false };
    expect(await view()).toMatchObject({ kind: 'ready', pageProblem: 'unsupported', page: null });
    tab = { active: false, url: 'https://example.com/login' };
    expect(await view()).toMatchObject({ kind: 'ready', pageProblem: 'unsupported', page: null });
    expect(probe).not.toHaveBeenCalled();
    expect(app.requests).toEqual([]);
  });

  it('a click after the grant ended (the tab loaded another site, or another tab is active) fills nothing', async () => {
    withLogins();
    await pair();
    const [first] = await ready();
    tab = { active: true }; // the URL is withheld again: the grant ended
    expect((await controller.handle({ type: 'fill', instance: A, ref: first!.ref, confirmed: false })).outcome)
      .toEqual({ kind: 'failed', code: 'PAGE_CHANGED' });
    tab = { active: false, url: 'https://example.com/login' }; // the side panel's window shows another tab now
    expect((await controller.handle({ type: 'fill', instance: A, ref: first!.ref, confirmed: false })).outcome)
      .toEqual({ kind: 'failed', code: 'PAGE_CHANGED' });
    expect(injector.calls.filter((c) => c.write)).toEqual([]);
    expect(app.requests.filter((r) => r.type !== 'candidates')).toEqual([]);
  });

  it('names the page it showed (for the popup\'s panel hand-off), and forgets it on request', async () => {
    withLogins();
    await pair();
    expect(controller.shown()).toBeNull();
    const [first] = await ready();
    expect(controller.shown()).toEqual({ tabId: TAB, origin: 'https://example.com' });
    controller.forgetView();
    expect(controller.shown()).toBeNull();
    expect((await controller.handle({ type: 'fill', instance: A, ref: first!.ref, confirmed: false })).outcome)
      .toEqual({ kind: 'failed', code: 'NOT_FOUND' });
    expect(injector.calls.filter((c) => c.write)).toEqual([]);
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

describe('the side panel\'s approved origin', () => {
  const EVIL = { kind: 'ask', page: { origin: 'https://evil.example', scheme: 'https', host: 'evil.example', port: 443 } };

  it('builds the view only for exactly the approved origin: another one is ask, before any probe or lookup', async () => {
    withLogins();
    await pair();
    const probe = vi.spyOn(injector, 'probe');
    tab = { active: true, url: 'https://evil.example/login' };
    expect((await controller.handle({ type: 'view', tabId: TAB, show: 'https://example.com' }, 'https://example.com'))
      .view).toEqual(EVIL);
    // approved while the page could not be read: a page readable now is not shown either
    expect((await controller.handle({ type: 'view', tabId: TAB }, null)).view).toEqual(EVIL);
    expect(probe).not.toHaveBeenCalled();
    expect(app.requests).toEqual([]);
    expect(controller.shown()).toBeNull();
    // the approved origin itself is shown
    tab = { active: true, url: 'https://example.com/login' };
    expect((await controller.handle({ type: 'view', tabId: TAB }, 'https://example.com')).view)
      .toMatchObject({ kind: 'ready', page: { origin: 'https://example.com' } });
  });

  it('a pairing finished after the tab went to another origin re-views it as ask, not with its logins', async () => {
    withLogins();
    const probe = vi.spyOn(injector, 'probe');
    expect((await controller.handle({ type: 'view', tabId: TAB }, 'https://example.com')).view)
      .toEqual({ kind: 'unpaired' });
    tab = { active: true, url: 'https://evil.example/' };
    expect((await controller.handle({ type: 'pair-begin' })).view).toMatchObject({ kind: 'pairing' });
    const confirmed = await controller.handle({ type: 'pair-confirm', code: '482913' });
    expect(confirmed.view).toEqual(EVIL);
    expect(probe).not.toHaveBeenCalled();
    expect(app.requests.filter((r) => r.type === 'candidates')).toEqual([]);
    // the toolbar popup (no approved origin) keeps its behaviour: its click granted the page it shows
    expect((await controller.handle({ type: 'view', tabId: TAB })).view).toMatchObject({ kind: 'ready' });
  });

  it('the gate and the controller see different origins (the tab navigated in between): ask, nothing probed',
    async () => {
      withLogins();
      await pair();
      const probe = vi.spyOn(injector, 'probe');
      // the gate reads example.com (no host permissions: built at once) …
      const gate = new PanelGate({ tabs: { get: async () => ({ active: true, url: 'https://example.com/login' }) },
        hostAccess: async () => false, now: () => 0 });
      // … but the controller then reads evil.example
      tab = { active: true, url: 'https://evil.example/login' };
      expect((await route({ type: 'view', tabId: TAB }, 'panel:x', controller, gate)).view).toEqual(EVIL);
      // the same through the popup's hand-off
      gate.offer({ tabId: TAB, origin: 'https://example.com' });
      expect((await route({ type: 'view', tabId: TAB }, 'panel:x', controller, gate)).view).toEqual(EVIL);
      expect(probe).not.toHaveBeenCalled();
      expect(app.requests.filter((r) => r.type === 'candidates')).toEqual([]);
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

  it('fills a code and has the app copy the code, the password and the username', async () => {
    const [exact] = await ready();
    injector.result = { ok: true, username: false, password: false, code: true };
    expect((await controller.handle({ type: 'fill-code', instance: A, ref: exact!.ref })).outcome)
      .toEqual({ kind: 'done', what: 'filled' });
    expect(injector.calls.at(-1)).toMatchObject({ mode: 'code', write: true, first: '654321' });
    expect((await controller.handle({ type: 'copy', instance: A, ref: exact!.ref, what: 'totp', confirmed: false })).outcome)
      .toEqual({ kind: 'copied', what: 'totp', period: 30, remaining: 17 });
    expect((await controller.handle({ type: 'copy', instance: A, ref: exact!.ref, what: 'password', confirmed: false })).outcome)
      .toEqual({ kind: 'copied', what: 'password' });
    expect((await controller.handle({ type: 'copy', instance: A, ref: exact!.ref, what: 'username', confirmed: false })).outcome)
      .toEqual({ kind: 'copied', what: 'username' });
    expect(app.copied).toHaveLength(3);
    expect(app.copied[0]).toBe('654321');
    // nothing was written into the page and no secret frame was asked for by a copy
    expect(injector.calls.filter((c) => c.write)).toHaveLength(1);
    expect(app.requests.filter((r) => r.type === 'secret').map((r) => r.what)).toEqual(['totp']);
  });

  it('a site match: its password and code are copied only after the confirmation, its username at once', async () => {
    const [, site] = await ready();
    expect(site!.match).toBe('site');
    for (const what of ['password', 'totp'] as const) {
      expect((await controller.handle({ type: 'copy', instance: A, ref: site!.ref, what, confirmed: false }))
        .outcome).toEqual({ kind: 'failed', code: what === 'totp' ? 'NO_TOTP' : 'CONFIRM_SITE' });
    }
    expect(app.requests.filter((r) => r.type === 'copy')).toEqual([]);
    expect((await controller.handle({ type: 'copy', instance: A, ref: site!.ref, what: 'username', confirmed: false }))
      .outcome).toEqual({ kind: 'copied', what: 'username' });
    expect((await controller.handle({ type: 'copy', instance: A, ref: site!.ref, what: 'password', confirmed: true }))
      .outcome).toEqual({ kind: 'copied', what: 'password' });
    expect(app.copied).toEqual(['bob', 'pw-bob']);
    // the app gets the confirmation with the request: it refuses the site match's password without it
    const sent = app.requests.filter((r) => r.type === 'copy');
    expect(sent.map((r) => r.confirmed)).toEqual([undefined, true]);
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

  it('fill codes off: refuses with FILL_CODES_OFF, also Copy code (the same exposure); logins still work', async () => {
    const [exact] = await ready();
    settings = { ...DEFAULT_SETTINGS, fillCodes: false };
    expect((await controller.handle({ type: 'fill-code', instance: A, ref: exact!.ref })).outcome)
      .toEqual({ kind: 'failed', code: 'FILL_CODES_OFF' });
    expect(injector.calls).toEqual([]);
    expect(app.requests.filter((r) => r.type === 'secret')).toEqual([]);
    expect((await controller.handle({ type: 'fill', instance: A, ref: exact!.ref, confirmed: false })).outcome)
      .toEqual({ kind: 'done', what: 'filled' });
    expect((await controller.handle({ type: 'copy', instance: A, ref: exact!.ref, what: 'totp', confirmed: false })).outcome)
      .toEqual({ kind: 'failed', code: 'FILL_CODES_OFF' });
    expect((await controller.handle({ type: 'copy', instance: A, ref: exact!.ref, what: 'password', confirmed: false }))
      .outcome).toMatchObject({ kind: 'copied', what: 'password' });
    expect(app.requests.filter((r) => r.type === 'copy').map((r) => r.what)).toEqual(['password']);
  });

  it('fill logins off: refuses Copy password too; Copy username and Copy code still work', async () => {
    const [exact] = await ready();
    settings = { ...DEFAULT_SETTINGS, fillLogins: false };
    expect((await controller.handle({ type: 'copy', instance: A, ref: exact!.ref, what: 'password', confirmed: false }))
      .outcome).toEqual({ kind: 'failed', code: 'FILL_LOGINS_OFF' });
    expect((await controller.handle({ type: 'copy', instance: A, ref: exact!.ref, what: 'username', confirmed: false }))
      .outcome).toEqual({ kind: 'copied', what: 'username' });
    expect((await controller.handle({ type: 'copy', instance: A, ref: exact!.ref, what: 'totp', confirmed: false }))
      .outcome).toMatchObject({ kind: 'copied', what: 'totp' });
    expect(app.copied).toEqual(['ann', '654321']);
  });

  it('reads the settings for every click, so a change applies to the next one', async () => {
    const [exact] = await ready();
    settingsReads = 0; // the view reads them too (cards and identities)
    settings = { ...DEFAULT_SETTINGS, fillLogins: false };
    expect((await controller.handle({ type: 'fill', instance: A, ref: exact!.ref, confirmed: false })).outcome)
      .toEqual({ kind: 'failed', code: 'FILL_LOGINS_OFF' });
    settings = DEFAULT_SETTINGS;
    expect((await controller.handle({ type: 'fill', instance: A, ref: exact!.ref, confirmed: false })).outcome)
      .toEqual({ kind: 'done', what: 'filled' });
    expect(settingsReads).toBe(2);
  });
});

describe('save and generate (concept 9)', () => {
  const OPTIONS = { mode: 'characters', length: 32, classes: 'luds' } as const;

  async function readyWithLogins(): Promise<void> {
    withLogins();
    await pair();
    expect((await view()).kind).toBe('ready');
  }

  it('saves the login of the form: reads it at the click, shows the proposal, writes only on Confirm', async () => {
    await readyWithLogins();
    injector.result = { ok: true, username: true, password: true, code: false,
      values: { username: ' carl ', password: 'typed-pw' } };
    const outcome = (await controller.handle({ type: 'save', instance: A })).outcome!;
    expect(outcome.kind).toBe('proposal');
    if (outcome.kind !== 'proposal') throw new Error();
    expect(outcome.proposal).toMatchObject({ kind: 'save', action: 'create', username: 'carl', host: 'example.com' });
    expect(JSON.stringify(outcome)).not.toContain('typed-pw'); // the popup never sees the password
    expect(injector.calls.map((c) => [c.mode, c.write])).toEqual([['save', false]]);
    expect(app.received).toEqual(['typed-pw']);
    expect(app.instances.get(A)!.logins).toHaveLength(2); // nothing written yet
    const done = await controller.handle({ type: 'write-confirm', instance: A, token: outcome.proposal.token });
    expect(done.outcome).toEqual({ kind: 'done', what: 'created' });
    expect(app.instances.get(A)!.logins.map((l) => l.username)).toContain('carl');
    const again = await controller.handle({ type: 'write-confirm', instance: A, token: outcome.proposal.token });
    expect(again.outcome).toEqual({ kind: 'failed', code: 'NOT_FOUND' });
  });

  it('proposes an update for a known login with another password', async () => {
    await readyWithLogins();
    injector.result = { ok: true, username: true, password: true, code: false,
      values: { username: 'ann', password: 'changed' } };
    const outcome = (await controller.handle({ type: 'save', instance: A })).outcome!;
    if (outcome.kind !== 'proposal') throw new Error(outcome.kind);
    expect(outcome.proposal).toMatchObject({ action: 'update', title: 'Example' });
    expect((await controller.handle({ type: 'write-confirm', instance: A, token: outcome.proposal.token })).outcome)
      .toEqual({ kind: 'done', what: 'updated' });
  });

  it('confirms only its own proposal, on the same page', async () => {
    await readyWithLogins();
    injector.result = { ok: true, username: true, password: true, code: false, values: { username: 'x', password: 'y' } };
    const outcome = (await controller.handle({ type: 'save', instance: A })).outcome!;
    if (outcome.kind !== 'proposal') throw new Error(outcome.kind);
    expect((await controller.handle({ type: 'write-confirm', instance: A, token: 'A'.repeat(22) })).outcome)
      .toEqual({ kind: 'failed', code: 'NOT_FOUND' });
    tab = { active: true, url: 'https://evil.example/' };
    expect((await controller.handle({ type: 'write-confirm', instance: A, token: outcome.proposal.token })).outcome)
      .toEqual({ kind: 'failed', code: 'PAGE_CHANGED' });
    expect(app.requests.filter((r) => r.type === 'write.confirm')).toHaveLength(0);
  });

  it('reports the form checks and the app refusals, and never sends an empty password', async () => {
    await readyWithLogins();
    injector.result = { ok: false, reason: 'PASSWORD_MISMATCH' };
    expect((await controller.handle({ type: 'save', instance: A })).outcome).toEqual({ kind: 'failed',
      code: 'PASSWORD_MISMATCH' });
    injector.result = { ok: true, username: false, password: true, code: false, values: { username: '', password: '' } };
    expect((await controller.handle({ type: 'save', instance: A })).outcome).toEqual({ kind: 'failed',
      code: 'EMPTY_PASSWORD' });
    expect(app.requests.filter((r) => r.type === 'save')).toHaveLength(0);
    app.writeScope = false;
    injector.result = { ok: true, username: true, password: true, code: false, values: { username: 'a', password: 'b' } };
    expect((await controller.handle({ type: 'save', instance: A })).outcome).toEqual({ kind: 'failed', code: 'NO_WRITE' });
  });

  it('generate: the app writes the login before the password is filled into both new-password fields', async () => {
    await readyWithLogins();
    injector.result = { ok: true, username: true, password: true, code: false, suggestion: 'new@example.com' };
    const form = (await controller.handle({ type: 'generate-prepare' })).outcome!;
    expect(form).toEqual({ kind: 'generate-form', username: 'new@example.com' });
    const outcome = (await controller.handle({ type: 'generate', instance: A, username: 'new@example.com',
      options: OPTIONS })).outcome!;
    if (outcome.kind !== 'proposal') throw new Error(outcome.kind);
    expect(outcome.proposal).toMatchObject({ kind: 'generate', action: 'create' });
    expect(app.requests.find((r) => r.type === 'generate')).toMatchObject({ length: 32, classes: 'luds',
      username: 'new@example.com' });
    const fill = injector.fill.bind(injector);
    injector.fill = async (target, origin, mode, write, first, second) => {
      if (write) app.log.push(`page:${mode}`);
      return fill(target, origin, mode, write, first, second);
    };
    const done = await controller.handle({ type: 'write-confirm', instance: A, token: outcome.proposal.token });
    expect(done.outcome).toEqual({ kind: 'done', what: 'filled' });
    expect(app.log).toEqual(['app:generated', 'page:new']);
    const written = injector.calls.filter((c) => c.write);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ mode: 'new', first: 'new@example.com', second: app.generated[0] });
  });

  it('generate: a fill that fails after the write says that the login is saved', async () => {
    await readyWithLogins();
    injector.result = { ok: true, username: true, password: true, code: false };
    const outcome = (await controller.handle({ type: 'generate', instance: A, username: 'z', options: OPTIONS })).outcome!;
    if (outcome.kind !== 'proposal') throw new Error(outcome.kind);
    const fill = injector.fill.bind(injector);
    injector.fill = async (target, origin, mode, write, first, second) =>
      write ? { ok: false, reason: 'FORM_HIDDEN' } : fill(target, origin, mode, write, first, second);
    expect((await controller.handle({ type: 'write-confirm', instance: A, token: outcome.proposal.token })).outcome)
      .toEqual({ kind: 'failed', code: 'GENERATED_NOT_FILLED' });
    expect(app.instances.get(A)!.logins.some((l) => l.username === 'z')).toBe(true);
  });

  it('generate: no proposal on a page without a new-password field', async () => {
    await readyWithLogins();
    injector.result = { ok: false, reason: 'NO_NEW_PASSWORD_FIELD' };
    expect((await controller.handle({ type: 'generate-prepare' })).outcome).toEqual({ kind: 'failed',
      code: 'NO_NEW_PASSWORD_FIELD' });
    expect((await controller.handle({ type: 'generate', instance: A, username: 'z', options: OPTIONS })).outcome)
      .toEqual({ kind: 'failed', code: 'NO_NEW_PASSWORD_FIELD' });
    expect(app.requests.filter((r) => r.type === 'generate')).toHaveLength(0);
  });

  it('cancel drops the proposal at the app', async () => {
    await readyWithLogins();
    injector.result = { ok: true, username: true, password: true, code: false, values: { username: 'q', password: 'w' } };
    const outcome = (await controller.handle({ type: 'save', instance: A })).outcome!;
    if (outcome.kind !== 'proposal') throw new Error(outcome.kind);
    expect((await controller.handle({ type: 'write-cancel', instance: A, token: outcome.proposal.token })).outcome)
      .toEqual({ kind: 'done', what: 'cancelled' });
    expect(app.proposals.size).toBe(0);
  });
});

describe('Search in Hatchlock (concept 5.6)', () => {
  beforeEach(async () => {
    app.addInstance(A, 'UNLOCKED', []);
    await pair();
    tab = { active: true, url: 'https://new.example/login' };
    injector.origin = 'https://new.example';
  });

  it('sends only the page\'s origin, and fills the one login chosen in the app like any other', async () => {
    expect(await ready()).toEqual([]);
    const outcome = (await controller.handle({ type: 'pick', instance: A })).outcome;
    expect(outcome).toEqual({ kind: 'done', what: 'picking' });
    const sent = app.requests.filter((r) => r.type === 'pick');
    expect(sent).toEqual([{ type: 'pick', scheme: 'https', host: 'new.example', port: 443 }]);
    // the user chose "Example" in the app: the next lookup of this page lists it, and only it
    app.instances.get(A)!.logins.push({ title: 'Example', username: 'ann', password: 'pw-ann', host: 'new.example',
      matchedHost: 'new.example', match: 'picked' });
    const [picked] = await ready();
    expect(picked).toMatchObject({ title: 'Example', match: 'picked', matchedHost: 'new.example' });
    const fill = await controller.handle({ type: 'fill', instance: A, ref: picked!.ref, confirmed: false });
    expect(fill.outcome).toEqual({ kind: 'done', what: 'filled' }); // no confirmation naming two hosts
    expect(injector.calls.at(-1)).toMatchObject({ write: true, first: 'ann', second: 'pw-ann' });
  });

  it('asks for no picker on a page that imitates a saved site', async () => {
    app.instances.get(A)!.lookalikes = { 'new.example': { host: 'example.com', kind: 'strong' } };
    await view();
    expect((await controller.handle({ type: 'pick', instance: A })).outcome)
      .toEqual({ kind: 'failed', code: 'PICK_LOOKALIKE' });
    expect(app.requests.filter((r) => r.type === 'pick')).toEqual([]);
    app.instances.get(A)!.lookalikes = {};
    app.instances.get(A)!.pickError = 'LOOKALIKE';
    await view();
    expect((await controller.handle({ type: 'pick', instance: A })).outcome)
      .toEqual({ kind: 'failed', code: 'PICK_LOOKALIKE' }); // the app's bare refusal
  });

  it('passes the app\'s refusals on, and needs the page of the last view', async () => {
    app.instances.get(A)!.pickError = 'PICK_BUSY';
    await view();
    expect((await controller.handle({ type: 'pick', instance: A })).outcome)
      .toEqual({ kind: 'failed', code: 'PICK_BUSY' });
    tab = { active: true, url: 'https://other.example/' };
    expect((await controller.handle({ type: 'pick', instance: A })).outcome)
      .toEqual({ kind: 'failed', code: 'PAGE_CHANGED' });
  });
});

describe('the password check of a login', () => {
  beforeEach(async () => {
    app.addInstance(A, 'UNLOCKED', [
      { title: 'Example', username: 'ann', password: 'pw-ann', host: 'example.com', matchedHost: 'example.com',
        match: 'exact', health: ['weak', 'breached'] },
      { title: 'Fine', username: 'bob', password: 'pw-bob', host: 'example.com', matchedHost: 'example.com',
        match: 'exact' },
    ]);
    await pair();
  });

  it('passes the flags on and opens the app\'s check with only the ref and the page\'s origin', async () => {
    const [flagged, fine] = await ready();
    expect(flagged!.health).toEqual(['weak', 'breached']);
    expect(fine!.health).toEqual([]);
    const outcome = (await controller.handle({ type: 'open-health', instance: A, ref: flagged!.ref })).outcome;
    expect(outcome).toEqual({ kind: 'done', what: 'health-shown' });
    expect(app.requests.filter((r) => r.type === 'health.show')).toEqual([{ type: 'health.show', ref: flagged!.ref,
      scheme: 'https', host: 'example.com', port: 443 }]);
    expect(app.requests.some((r) => r.type === 'secret' || r.type === 'copy')).toBe(false);
  });

  it('refuses a login without a finding, a ref it did not list and another page', async () => {
    const [flagged, fine] = await ready();
    expect((await controller.handle({ type: 'open-health', instance: A, ref: fine!.ref })).outcome)
      .toEqual({ kind: 'failed', code: 'NOT_FOUND' });
    expect((await controller.handle({ type: 'open-health', instance: A, ref: 'unknown' })).outcome)
      .toEqual({ kind: 'failed', code: 'NOT_FOUND' });
    tab = { active: true, url: 'https://other.example/' };
    expect((await controller.handle({ type: 'open-health', instance: A, ref: flagged!.ref })).outcome)
      .toEqual({ kind: 'failed', code: 'PAGE_CHANGED' });
    expect(app.requests.filter((r) => r.type === 'health.show')).toEqual([]);
  });

  it('passes the app\'s refusal on', async () => {
    const [flagged] = await ready();
    app.instances.get(A)!.healthError = 'RATE_LIMITED';
    expect((await controller.handle({ type: 'open-health', instance: A, ref: flagged!.ref })).outcome)
      .toEqual({ kind: 'failed', code: 'RATE_LIMITED' });
  });
});
