// @vitest-environment jsdom
/**
 * The one-time code after a login was filled: the background remembers the fill (in memory, per tab, for minutes,
 * for its session) and the popup that opens on the code page of the same origin offers *Fill code* for that login
 * first; nothing is filled without the click. With *Copy the one-time code after filling a login* on, the app
 * copies the code right after the fill, within its budget of one secret a second. End to end: the popup, the
 * background's controller and a fake Hatchlock behind the real bridge.
 */
import { fireEvent, screen, waitFor } from '@testing-library/dom';
import { beforeEach, describe, expect, it } from 'vitest';
import { Controller, FILL_CODES_OFF, SECRET_SPACING_MS, type InjectTarget, type Injector,
  type TabInfo } from '../src/background/controller';
import { RECENT_FILL_MS, RecentFills } from '../src/background/recent';
import { Bridge } from '../src/bridge/bridge';
import { importPairingKey } from '../src/bridge/crypto';
import { memoryPairingStore } from '../src/bridge/pairing-store';
import type { FillMode, FillResult } from '../src/page/inject';
import { ACTION_DELAY_MS, Popup } from '../src/popup/app';
import type { CandidateView, Outcome, Request, Response, View } from '../src/shared/messages';
import { DEFAULT_SETTINGS, type Settings } from '../src/shared/settings';
import { FakeHatchlock, type FakeLogin } from './fake-hatchlock';

const A = '0123456789abcdef';
const TAB = 7;
const CODE = '654321';

const LOGINS: FakeLogin[] = [
  { title: 'Example', username: 'ann', password: 'pw-ann', host: 'example.com', matchedHost: 'example.com',
    match: 'exact', totp: CODE },
  { title: 'Plain', username: 'carl', password: 'pw-carl', host: 'example.com', matchedHost: 'example.com',
    match: 'exact' },
  { title: 'Accounts', username: 'bob', password: 'pw-bob', host: 'example.com', matchedHost: 'accounts.example.com',
    match: 'site', totp: '111222' },
];

/** The page of the tab: its origin follows the tab's URL; it has a one-time-code field or not. */
class PageInjector implements Injector {
  codeField = false;
  readonly calls: { mode: FillMode; write: boolean; first: string }[] = [];

  constructor(private readonly tab: () => TabInfo) {
  }

  async probe(tabId: number) {
    const url = this.tab().url;
    return url === undefined ? null : { origin: new URL(url).origin, target: { tabId, frameId: 0, documentId: 'd' } };
  }

  async fill(_target: InjectTarget, _origin: string, mode: FillMode, write: boolean, first: string):
    Promise<FillResult> {
    this.calls.push({ mode, write, first });
    if (mode === 'code' && !this.codeField) {
      return { ok: false, reason: 'NO_CODE_FIELD' };
    }
    return { ok: true, username: mode === 'login', password: mode === 'login', code: mode === 'code' };
  }
}

let app: FakeHatchlock;
let bridge: Bridge;
let tab: TabInfo;
let injector: PageInjector;
let settings: Settings;
let now: number;
let recent: RecentFills;
let slept: { ms: number; requests: number }[];

function controller(): Controller {
  return new Controller(bridge, { get: async () => tab }, injector, 'Chrome', async () => settings, recent,
    async (ms) => {
      slept.push({ ms, requests: app.requests.length });
      now += ms;
    });
}

let popupSide: Controller;

beforeEach(async () => {
  app = new FakeHatchlock();
  app.addInstance(A, 'UNLOCKED', LOGINS.map((l) => ({ ...l })));
  const store = memoryPairingStore();
  const { pairingId, key } = app.pair();
  store.current = { pairingId, key: await importPairingKey(new Uint8Array(key)) };
  bridge = new Bridge({ connect: app.connect, caller: app.caller, store, timeoutMs: 200 });
  tab = { active: true, url: 'https://example.com/login' };
  injector = new PageInjector(() => tab);
  settings = DEFAULT_SETTINGS;
  now = 1_000_000;
  app.clock = () => now;
  recent = new RecentFills(() => now);
  slept = [];
  popupSide = controller();
});

async function view(c: Controller = popupSide): Promise<Extract<View, { kind: 'ready' }>> {
  const v = (await c.handle({ type: 'view', tabId: TAB })).view!;
  if (v.kind !== 'ready') throw new Error(v.kind);
  return v;
}

function byTitle(v: Extract<View, { kind: 'ready' }>, title: string): CandidateView {
  return v.vaults.flatMap((x) => x.candidates).find((c) => c.title === title)!;
}

async function fill(title: string, confirmed = false, c: Controller = popupSide): Promise<Outcome> {
  const candidate = byTitle(await view(c), title);
  return (await c.handle({ type: 'fill', instance: A, ref: candidate.ref, confirmed })).outcome!;
}

/** The login page submits; the same origin asks for the code. */
function toCodePage(url = 'https://example.com/login/code'): void {
  tab = { active: true, url };
  injector.codeField = true;
}

describe('the login just filled is offered for its code', () => {
  it('on the code page of the same origin: that entry, with the new lookup\'s ref, and Fill code fills it', async () => {
    expect(await fill('Example')).toEqual({ kind: 'done', what: 'filled' });
    toCodePage();
    const v = await view();
    const example = byTitle(v, 'Example');
    expect(v.codeOffer).toEqual({ instance: A, ref: example.ref });
    expect(app.requests.filter((r) => r.type === 'secret' && r.what === 'totp')).toEqual([]); // only an offer
    expect(await popupSide.handle({ type: 'fill-code', instance: A, ref: example.ref }))
      .toEqual({ outcome: { kind: 'done', what: 'filled' } });
    expect(injector.calls.at(-1)).toEqual({ mode: 'code', write: true, first: CODE });
    // the code is in: nothing more to offer
    expect((await view()).codeOffer).toBeUndefined();
  });

  it('also in another UI (the inline menu\'s window) on that tab: the memory is shared', async () => {
    await fill('Example');
    toCodePage();
    expect((await view(controller())).codeOffer).toBeDefined();
  });

  it('not on a page without a one-time-code field (the check writes nothing)', async () => {
    await fill('Example');
    tab = { active: true, url: 'https://example.com/account' };
    expect((await view()).codeOffer).toBeUndefined();
    expect(injector.calls.filter((c) => c.mode === 'code').every((c) => !c.write)).toBe(true);
    injector.codeField = true;
    expect((await view()).codeOffer).toBeDefined(); // still remembered for the code page
  });

  it('not on another origin, and not again after it', async () => {
    await fill('Example');
    toCodePage('https://evil.example/code');
    expect((await view()).codeOffer).toBeUndefined();
    toCodePage();
    expect((await view()).codeOffer).toBeUndefined();
  });

  it('not on another tab', async () => {
    await fill('Example');
    toCodePage();
    const v = (await popupSide.handle({ type: 'view', tabId: TAB + 1 })).view!;
    expect(v.kind === 'ready' && v.codeOffer).toBeFalsy();
  });

  it('not for a login without a code, and not with Fill one-time codes off', async () => {
    await fill('Plain');
    toCodePage();
    expect((await view()).codeOffer).toBeUndefined();
    tab = { active: true, url: 'https://example.com/login' };
    await fill('Example');
    toCodePage();
    settings = { ...DEFAULT_SETTINGS, fillCodes: false };
    expect((await view()).codeOffer).toBeUndefined();
  });

  it('not when the entry cannot be told apart from another in the new lookup', async () => {
    await fill('Example');
    app.instances.get(A)!.logins.push({ ...LOGINS[0]!, password: 'other' });
    toCodePage();
    expect((await view()).codeOffer).toBeUndefined();
  });

  it('expires after five minutes', async () => {
    await fill('Example');
    toCodePage();
    now += RECENT_FILL_MS - 1;
    expect((await view()).codeOffer).toBeDefined();
    now += 1;
    expect((await view()).codeOffer).toBeUndefined();
    expect(recent.size).toBe(0);
  });

  it('ends when the tab closes or loads another origin; a same-origin load keeps it', async () => {
    await fill('Example');
    await recent.navigated(TAB, 'https://example.com/login/code', async () => undefined);
    expect(recent.size).toBe(1);
    // the address not given and not readable (the access granted for the click is gone): ended
    await recent.navigated(TAB, undefined, async () => undefined);
    expect(recent.size).toBe(0);

    tab = { active: true, url: 'https://example.com/login' };
    injector.codeField = false;
    await fill('Example');
    await recent.navigated(TAB, undefined, async () => 'https://example.com/2fa');
    expect(recent.size).toBe(1);
    await recent.navigated(TAB, 'https://other.example/', async () => 'https://example.com/');
    expect(recent.size).toBe(0);

    await fill('Example');
    recent.forget(TAB + 1);
    expect(recent.size).toBe(1);
    recent.forget(TAB); // tabs.onRemoved
    toCodePage();
    expect((await view()).codeOffer).toBeUndefined();
  });

  it('ends with a lock, even when the vault is unlocked again', async () => {
    await fill('Example');
    app.lock(A);
    expect((await popupSide.handle({ type: 'view', tabId: TAB })).view).toEqual({ kind: 'locked' });
    expect(recent.size).toBe(0);
    app.instances.get(A)!.state = 'UNLOCKED';
    toCodePage();
    expect((await view()).codeOffer).toBeUndefined();
  });

  it('ends with the session (the app forgot it) and with Disconnect', async () => {
    await fill('Example');
    app.dropSessions();
    toCodePage();
    expect((await view()).codeOffer).toBeUndefined();

    tab = { active: true, url: 'https://example.com/login' };
    await fill('Example');
    await popupSide.handle({ type: 'disconnect' });
    expect(recent.size).toBe(0);
  });
});

describe('copy the code after filling a login', () => {
  it('off (the default): no copy, no wait, the fill answers as before', async () => {
    expect(await fill('Example')).toEqual({ kind: 'done', what: 'filled' });
    expect(app.copied).toEqual([]);
    expect(app.requests.some((r) => r.type === 'copy')).toBe(false);
    expect(slept).toEqual([]);
  });

  it('on: the app copies the code once, a second after the password (its budget), and the answer says so',
    async () => {
      settings = { ...DEFAULT_SETTINGS, copyCodeAfterFill: true };
      app.secretSpacingMs = 1000;
      expect(await fill('Example')).toEqual({ kind: 'done', what: 'filled',
        code: { copied: true, period: 30, remaining: 17 } });
      expect(app.copied).toEqual([CODE]);
      const copies = app.requests.filter((r) => r.type === 'copy');
      expect(copies).toEqual([{ type: 'copy', ref: expect.any(String), scheme: 'https', host: 'example.com',
        port: 443, what: 'totp' }]);
      // the wait came after the password was released and before the copy
      const types = app.requests.map((r) => `${String(r.type)}:${typeof r.what === 'string' ? r.what : ''}`);
      expect(slept).toEqual([{ ms: SECRET_SPACING_MS, requests: types.indexOf('copy:totp') }]);
      expect(types.indexOf('secret:password')).toBeLessThan(types.indexOf('copy:totp'));
    });

  it('without the wait the app would refuse it (RATE_LIMITED): the fake app enforces the budget', async () => {
    settings = { ...DEFAULT_SETTINGS, copyCodeAfterFill: true };
    app.secretSpacingMs = SECRET_SPACING_MS + 1000;
    expect(await fill('Example')).toEqual({ kind: 'done', what: 'filled',
      code: { copied: false, code: 'RATE_LIMITED' } });
    expect(app.copied).toEqual([]);
    expect(app.requests.filter((r) => r.type === 'copy')).toHaveLength(1); // never retried
  });

  it('a budget used up (CONFIRM_IN_APP) is reported with the fill, which stays done', async () => {
    settings = { ...DEFAULT_SETTINGS, copyCodeAfterFill: true };
    app.instances.get(A)!.copyError = 'CONFIRM_IN_APP';
    expect(await fill('Example')).toEqual({ kind: 'done', what: 'filled',
      code: { copied: false, code: 'CONFIRM_IN_APP' } });
    expect(injector.calls.some((c) => c.mode === 'login' && c.write)).toBe(true);
  });

  it('respects Fill one-time codes: off, nothing is asked of the app', async () => {
    settings = { ...DEFAULT_SETTINGS, copyCodeAfterFill: true, fillCodes: false };
    expect(await fill('Example')).toEqual({ kind: 'done', what: 'filled',
      code: { copied: false, code: FILL_CODES_OFF } });
    expect(app.requests.some((r) => r.type === 'copy')).toBe(false);
  });

  it('not for a login without a code', async () => {
    settings = { ...DEFAULT_SETTINGS, copyCodeAfterFill: true };
    expect(await fill('Plain')).toEqual({ kind: 'done', what: 'filled' });
    expect(app.requests.some((r) => r.type === 'copy')).toBe(false);
  });

  it('a site match: only through the fill\'s confirmation naming both hosts, which goes to the app', async () => {
    settings = { ...DEFAULT_SETTINGS, copyCodeAfterFill: true };
    expect(await fill('Accounts')).toEqual({ kind: 'failed', code: 'CONFIRM_SITE' });
    expect(app.requests.some((r) => r.type === 'copy' || r.type === 'secret')).toBe(false);
    expect(await fill('Accounts', true)).toMatchObject({ kind: 'done', what: 'filled', code: { copied: true } });
    expect(app.requests.filter((r) => r.type === 'copy')).toEqual([expect.objectContaining({ what: 'totp',
      confirmed: true })]);
    expect(app.copied).toEqual(['111222']);
  });

  it('a refused fill copies nothing', async () => {
    settings = { ...DEFAULT_SETTINGS, copyCodeAfterFill: true, fillLogins: false };
    expect(await fill('Example')).toEqual({ kind: 'failed', code: 'FILL_LOGINS_OFF' });
    expect(app.requests.some((r) => r.type === 'copy')).toBe(false);
    expect(recent.size).toBe(0);
  });
});

describe('the popup', () => {
  let timers: { at: number; fn: () => void }[];
  let closed: number;
  let sent: Request[];
  /** The answers of the requests the popup sent, so a test can wait for the background's work to end. */
  let answers: Promise<Response>[];

  function advance(ms: number): void {
    now += ms;
    for (;;) {
      const due = timers.filter((t) => t.at <= now).sort((a, b) => a.at - b.at)[0];
      if (due === undefined) {
        return;
      }
      timers.splice(timers.indexOf(due), 1);
      due.fn();
    }
  }

  async function openPopup(c: Controller = controller(), arm = true): Promise<void> {
    timers = [];
    closed = 0;
    sent = [];
    answers = [];
    document.body.innerHTML = '<main id="app"></main>';
    const popup = new Popup({ root: document.getElementById('app')!, tabId: TAB, close: () => {
      closed += 1;
    }, openSettings: () => undefined,
    guard: { delayMs: ACTION_DELAY_MS, now: () => now, focused: () => true,
      later: (fn, ms) => timers.push({ at: now + ms, fn }), watchFocus: () => undefined, watchInput: () => undefined },
    send: (request): Promise<Response> => {
      sent.push(request);
      const answer = c.handle(JSON.parse(JSON.stringify(request)) as Request)
        .then((r) => JSON.parse(JSON.stringify(r)) as Response);
      answers.push(answer);
      return answer;
    } });
    await popup.start();
    await screen.findAllByText('Example');
    if (arm) {
      advance(ACTION_DELAY_MS);
    }
  }

  it('on the code page shows the filled login first with Fill code, guarded; one click fills the code', async () => {
    await fill('Example');
    toCodePage();
    await openPopup();
    const offer = document.querySelector('section.code-offer')!;
    expect(offer).toBeTruthy();
    // first: before the vault's list
    expect(offer.compareDocumentPosition(document.querySelector('ul')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(offer.textContent).toContain('You just filled Example (ann). This page asks for its one-time code.');
    const button = screen.getAllByRole('button', { name: 'Fill code' })[0]!;
    expect(offer.contains(button)).toBe(true);
    expect(button.className).toBe('primary');
    expect(sent.some((r) => r.type === 'fill-code')).toBe(false); // never automatic
    fireEvent.click(button);
    expect(sent.filter((r) => r.type === 'fill-code')).toHaveLength(1); // sent at the click, synchronously
    // the background's fill ends when its answer resolves (the check, the code from the app, the write); the popup
    // closes on that answer: wait for exactly these, never for real time
    await Promise.all(answers);
    await waitFor(() => expect(closed).toBe(1));
    expect(injector.calls.at(-1)).toEqual({ mode: 'code', write: true, first: CODE });
    expect(document.documentElement.outerHTML).not.toContain(CODE);
  });

  it('the offer\'s Fill code ignores a click before the guard\'s delay', async () => {
    await fill('Example');
    toCodePage();
    await openPopup(controller(), false);
    const button = document.querySelector<HTMLButtonElement>('section.code-offer button')!;
    expect(button.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(button);
    expect(sent.some((r) => r.type === 'fill-code')).toBe(false);
    advance(ACTION_DELAY_MS);
    expect(button.getAttribute('aria-disabled')).toBe('false');
  });

  it('no offer on the login page itself (no code field)', async () => {
    await openPopup();
    expect(document.querySelector('section.code-offer')).toBeNull();
  });

  it('after a fill with the copy on, stays open and says the app copied the code, with its countdown', async () => {
    settings = { ...DEFAULT_SETTINGS, copyCodeAfterFill: true };
    await openPopup();
    fireEvent.click(screen.getAllByRole('button', { name: 'Fill' })[0]!);
    await screen.findByText('Login filled. Hatchlock copied its one-time code — cleared in 20 s.');
    expect(closed).toBe(0);
    expect(screen.getByText('The copied code is valid for 17 s more.')).toBeTruthy();
    expect(app.copied).toEqual([CODE]);
    expect(document.documentElement.outerHTML).not.toContain(CODE);
  });

  it('after a fill whose code was not copied, says why and offers what helps', async () => {
    settings = { ...DEFAULT_SETTINGS, copyCodeAfterFill: true };
    app.instances.get(A)!.copyError = 'CONFIRM_IN_APP';
    await openPopup();
    fireEvent.click(screen.getAllByRole('button', { name: 'Fill' })[0]!);
    await screen.findByText(/^Login filled\. Its one-time code was not copied: /);
    expect(screen.getByRole('button', { name: 'Open Hatchlock' })).toBeTruthy();
    expect(closed).toBe(0);
  });

  it('after a fill with the copy off, closes as before', async () => {
    await openPopup();
    fireEvent.click(screen.getAllByRole('button', { name: 'Fill' })[0]!);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(closed).toBe(1);
    expect(app.copied).toEqual([]);
  });
});
