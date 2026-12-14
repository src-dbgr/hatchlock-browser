// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from '@testing-library/dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Popup, frameSiteText, messageOf } from '../src/popup/app';
import type { CandidateView, LookalikeView, Request, Response, View } from '../src/shared/messages';

const A = '0123456789abcdef';
const page = { origin: 'https://example.com', scheme: 'https' as const, host: 'example.com', port: 443 };

function candidate(over: Partial<CandidateView> = {}): CandidateView {
  return { instance: A, ref: 'ref-1', title: 'Example', username: 'ann', matchedHost: 'example.com', match: 'exact',
    reprompt: false, hasTotp: false, health: [], ...over };
}

function readyView(candidates: CandidateView[], over: Partial<Extract<View, { kind: 'ready' }>> = {}): View {
  return { kind: 'ready', page, pageProblem: null, vaults: [{ instance: A, vault: 'Personal', candidates,
    truncated: false, lookalike: null }], locked: 0, noAccess: 0, lookupProblem: null, ...over };
}

let requests: Request[];
let answer: (request: Request) => Response;
let close: ReturnType<typeof vi.fn<() => void>>;
let openSettings: ReturnType<typeof vi.fn<() => void>>;

async function open(view: View): Promise<void> {
  const first = answer;
  answer = (request) => (request.type === 'view' ? { view } : first(request));
  document.body.innerHTML = '<main id="app"></main>';
  const popup = new Popup({ root: document.getElementById('app')!, tabId: 3, close, openSettings,
    // no delay here; the guard's own tests are in 'the action guard'
    guard: { delayMs: 0, now: () => 0, focused: () => true, later: () => undefined, watchFocus: () => undefined,
      watchInput: () => undefined },
    send: async (request) => {
      requests.push(request);
      return answer(request);
    } });
  await popup.start();
}

beforeEach(() => {
  requests = [];
  answer = () => ({});
  close = vi.fn<() => void>();
  openSettings = vi.fn<() => void>();
});

describe('status states', () => {
  it('asks for the view of the current tab', async () => {
    await open({ kind: 'locked' });
    expect(requests[0]).toEqual({ type: 'view', tabId: 3 });
  });

  it('not running: offers Start Hatchlock', async () => {
    await open({ kind: 'not-running' });
    expect(screen.getByText('Hatchlock is not running.')).toBeTruthy();
    answer = () => ({ outcome: { kind: 'failed', code: 'START_FAILED' }, view: { kind: 'not-running' } });
    fireEvent.click(screen.getByRole('button', { name: 'Start Hatchlock' }));
    await screen.findByText(/could not be started from the browser/);
    expect(requests.at(-1)).toEqual({ type: 'start' });
  });

  it('locked: offers Open Hatchlock and never a passphrase field', async () => {
    await open({ kind: 'locked' });
    expect(screen.getByText('Hatchlock is locked.')).toBeTruthy();
    expect(document.querySelector('input')).toBeNull();
    answer = () => ({ outcome: { kind: 'done', what: 'opened' } });
    fireEvent.click(screen.getByRole('button', { name: 'Open Hatchlock' }));
    await screen.findByText('Hatchlock opened its window in your browser.');
    expect(requests.at(-1)).toEqual({ type: 'open-app' });
  });

  it('no host: explains the setup', async () => {
    await open({ kind: 'no-host' });
    expect(screen.getByText('Hatchlock\'s browser connection is not set up.')).toBeTruthy();
  });

  it('host failed: lists the likely causes with their actions, Java option variables among them', async () => {
    await open({ kind: 'host-failed' });
    expect(screen.getByText('The connection to Hatchlock stopped.')).toBeTruthy();
    const hints = [...document.querySelectorAll('ul.hints li')].map((li) => li.textContent);
    expect(hints).toEqual([
      'A one-off failure: open this popup again.',
      'Java option variables such as _JAVA_OPTIONS or JAVA_TOOL_OPTIONS are set for the browser: remove them and '
        + 'restart the browser.',
      'Hatchlock was moved or is installed where others can change it: in Hatchlock, open Settings, Browser '
        + 'extension, Set up browsers.',
    ]);
    expect(document.body.textContent).not.toContain('must be installed where only you');
  });

  it('revoked: Connect again and Forget, nothing deleted by itself', async () => {
    await open({ kind: 'revoked' });
    expect(screen.getByText('This browser is no longer connected to Hatchlock.')).toBeTruthy();
    expect(requests.map((r) => r.type)).toEqual(['view']);
    answer = () => ({ outcome: { kind: 'done', what: 'forgotten' }, view: { kind: 'unpaired' } });
    fireEvent.click(screen.getByRole('button', { name: 'Forget' }));
    await screen.findByText('Connect this browser to Hatchlock.');
  });

  it('rogue host: says so', async () => {
    await open({ kind: 'rogue' });
    expect(screen.getByText('This is not your Hatchlock.')).toBeTruthy();
  });
});

describe('messages', () => {
  it('asks to update both sides when the extension and the app speak other protocol versions', () => {
    expect(messageOf('PROTO_MISMATCH')).toBe(
      'This extension and the Hatchlock app do not fit together. Update both to their latest versions.');
  });
});

describe('pairing', () => {
  it('begins, takes the 6-digit code, shows wrong codes, and lands on the list', async () => {
    await open({ kind: 'unpaired' });
    answer = () => ({ view: { kind: 'pairing', expires: '2026-12-10T10:02:00Z', attemptsLeft: 3 } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect to Hatchlock' }));
    const input = await screen.findByLabelText('Code');
    expect(requests.at(-1)).toEqual({ type: 'pair-begin' });
    answer = () => ({ outcome: { kind: 'failed', code: 'WRONG_CODE', attemptsLeft: 2 },
      view: { kind: 'pairing', expires: '2026-12-10T10:02:00Z', attemptsLeft: 2 } });
    fireEvent.input(input, { target: { value: '111111' } });
    fireEvent.submit(input.closest('form')!);
    await screen.findByText('Wrong code. 2 attempts left.');
    expect(requests.at(-1)).toEqual({ type: 'pair-confirm', code: '111111' });
    answer = () => ({ view: readyView([candidate()]) });
    fireEvent.input(screen.getByLabelText('Code'), { target: { value: '482913' } });
    fireEvent.submit(screen.getByLabelText('Code').closest('form')!);
    await screen.findByText('Example');
  });

  it('does not send a code that is not 6 digits', async () => {
    await open({ kind: 'pairing', expires: 'x', attemptsLeft: 3 });
    fireEvent.input(screen.getByLabelText('Code'), { target: { value: '12a' } });
    fireEvent.submit(screen.getByLabelText('Code').closest('form')!);
    expect(requests.map((r) => r.type)).toEqual(['view']);
  });
});

describe('candidates', () => {
  it('lists title, username and the matched host, and fills an exact match with one click', async () => {
    await open(readyView([candidate(), candidate({ ref: 'ref-2', title: 'Other', username: 'bob',
      matchedHost: 'www.example.com' })]));
    expect(screen.getByText('ann')).toBeTruthy();
    expect(screen.getByText('from www.example.com')).toBeTruthy();
    answer = () => ({ outcome: { kind: 'done', what: 'filled' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Fill' })[0]!);
    await waitFor(() => expect(close).toHaveBeenCalled());
    expect(requests.at(-1)).toEqual({ type: 'fill', instance: A, ref: 'ref-1', confirmed: false });
  });

  it('a site match needs a confirmation that names both hosts', async () => {
    await open(readyView([candidate({ matchedHost: 'accounts.example.com', match: 'site' })],
      { page: { ...page, host: 'sites.example.com', origin: 'https://sites.example.com' } }));
    expect(screen.getByText('Other addresses of this site')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Fill' }));
    expect(requests.map((r) => r.type)).toEqual(['view']);
    screen.getByText('Fill the login of accounts.example.com into sites.example.com?');
    answer = () => ({ outcome: { kind: 'done', what: 'filled' } });
    fireEvent.click(screen.getByRole('button', { name: 'Fill' }));
    await waitFor(() => expect(close).toHaveBeenCalled());
    expect(requests.at(-1)).toEqual({ type: 'fill', instance: A, ref: 'ref-1', confirmed: true });
  });

  it('shows CONFIRM_IN_APP and REPROMPT with Open Hatchlock', async () => {
    await open(readyView([candidate({ reprompt: true })]));
    expect(screen.getByText('Protected')).toBeTruthy();
    answer = () => ({ outcome: { kind: 'failed', code: 'REPROMPT' } });
    fireEvent.click(screen.getByRole('button', { name: 'Fill' }));
    await screen.findByText(/confirm it with your master passphrase in the Hatchlock app/);
    expect(screen.getByRole('button', { name: 'Open Hatchlock' })).toBeTruthy();
    answer = () => ({ outcome: { kind: 'failed', code: 'CONFIRM_IN_APP' } });
    fireEvent.click(screen.getByRole('button', { name: 'Fill' }));
    await screen.findByText('Confirm this in the Hatchlock app, then click again.');
    expect(close).not.toHaveBeenCalled();
  });

  it('says when the form is hidden', async () => {
    await open(readyView([candidate()]));
    answer = () => ({ outcome: { kind: 'failed', code: 'FORM_HIDDEN' } });
    fireEvent.click(screen.getByRole('button', { name: 'Fill' }));
    await screen.findByText('The login form is hidden or covered on this page.');
  });

  it('has the app copy the username, the password and the code, and fills codes for entries with one', async () => {
    await open(readyView([candidate({ hasTotp: true })]));
    answer = () => ({ outcome: { kind: 'copied', what: 'totp', period: 30, remaining: 9 } });
    fireEvent.click(screen.getByRole('button', { name: 'Copy code' }));
    await screen.findByText('Code copied — cleared in 20 s.');
    expect(screen.getByText('The copied code is valid for 9 s more.')).toBeTruthy();
    expect(requests.at(-1)).toEqual({ type: 'copy', instance: A, ref: 'ref-1', what: 'totp', confirmed: false });
    answer = () => ({ outcome: { kind: 'copied', what: 'password' } });
    fireEvent.click(screen.getByRole('button', { name: 'Copy password' }));
    await screen.findByText('Password copied — cleared in 20 s.');
    expect(document.querySelector('[data-countdown]')).toBeNull();
    expect(requests.at(-1)).toEqual({ type: 'copy', instance: A, ref: 'ref-1', what: 'password', confirmed: false });
    answer = () => ({ outcome: { kind: 'copied', what: 'username' } });
    fireEvent.click(screen.getByRole('button', { name: 'Copy username' }));
    await screen.findByText('Username copied — cleared in 20 s.');
    expect(requests.at(-1)).toEqual({ type: 'copy', instance: A, ref: 'ref-1', what: 'username', confirmed: false });
    answer = () => ({ outcome: { kind: 'done', what: 'filled' } });
    fireEvent.click(screen.getByRole('button', { name: 'Fill code' }));
    await waitFor(() => expect(close).toHaveBeenCalled());
    expect(requests.at(-1)).toEqual({ type: 'fill-code', instance: A, ref: 'ref-1' });
  });

  it('a site match: Copy password and Copy code ask first, naming both hosts; Copy username does not', async () => {
    await open(readyView([candidate({ matchedHost: 'accounts.example.com', match: 'site', hasTotp: true })],
      { page: { ...page, host: 'sites.example.com', origin: 'https://sites.example.com' } }));
    fireEvent.click(screen.getByRole('button', { name: 'Copy password' }));
    expect(requests.map((r) => r.type)).toEqual(['view']);
    const question = screen.getByText('Copy the password of accounts.example.com for sites.example.com?');
    const confirm = screen.getByRole('button', { name: 'Copy password' });
    expect(document.activeElement).toBe(confirm);
    expect(confirm.getAttribute('aria-describedby')).toContain(question.id);
    answer = () => ({ outcome: { kind: 'copied', what: 'password' } });
    fireEvent.click(confirm);
    await screen.findByText('Password copied — cleared in 20 s.');
    expect(requests.at(-1)).toEqual({ type: 'copy', instance: A, ref: 'ref-1', what: 'password', confirmed: true });

    fireEvent.click(screen.getByRole('button', { name: 'Copy code' }));
    screen.getByText('Copy the one-time code of accounts.example.com for sites.example.com?');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Copy code' }));
    expect(requests.filter((r) => r.type === 'copy')).toHaveLength(1);

    answer = () => ({ outcome: { kind: 'copied', what: 'username' } });
    fireEvent.click(screen.getByRole('button', { name: 'Copy username' }));
    await screen.findByText('Username copied — cleared in 20 s.');
    expect(requests.at(-1)).toEqual({ type: 'copy', instance: A, ref: 'ref-1', what: 'username', confirmed: false });
  });

  it('offers Fill as the main button and the copies as secondary ones', async () => {
    await open(readyView([candidate({ hasTotp: true })]));
    expect(screen.getByRole('button', { name: 'Fill' }).className).toBe('primary');
    for (const name of ['Copy username', 'Copy password', 'Copy code']) {
      expect(screen.getByRole('button', { name }).className).toBe('secondary');
    }
  });

  it('shows vault text as text, never as markup', async () => {
    await open(readyView([candidate({ title: '<img src=x onerror=alert(1)>' })]));
    expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeTruthy();
    expect(document.querySelector('img')).toBeNull();
  });

  it('shows punycode next to the Unicode form', async () => {
    await open(readyView([candidate({ matchedHost: 'xn--bcher-kva.example' })]));
    expect(screen.getByText('from bücher.example (xn--bcher-kva.example)')).toBeTruthy();
  });

  it('marks an http page, and says when nothing matches', async () => {
    await open(readyView([], { page: { origin: 'http://example.com', scheme: 'http', host: 'example.com', port: 80 },
      vaults: [] }));
    expect(screen.getByText(/not encrypted/)).toBeTruthy();
    expect(screen.getByText('No logins for example.com.')).toBeTruthy();
  });

  const strong = (host: string): LookalikeView => ({ host, kind: 'strong' });
  const weak = (host: string): LookalikeView => ({ host, kind: 'weak' });
  const only = (lookalike: LookalikeView | null, candidates: CandidateView[] = [], instance = A) => ({
    instance, vault: instance, candidates, truncated: false, lookalike });

  it('warns on a strong lookalike instead of saying "No logins", naming both hosts, with nothing to fill', async () => {
    const lookalikePage = { origin: 'https://g1thub.com', scheme: 'https' as const, host: 'g1thub.com', port: 443 };
    await open(readyView([], { page: lookalikePage, vaults: [only(strong('github.com'))] }));
    const alert = document.querySelector<HTMLElement>('.lookalike')!;
    // announced at once through the popup's alert region
    expect(screen.getByRole('alert').textContent).toBe('This is not github.com. You saved a login for github.com; '
      + 'this page is g1thub.com. Hatchlock fills nothing here. If you want that site, type its address yourself.');
    expect(alert.textContent).toContain('This is not github.com.');
    expect(alert.textContent).toContain('You saved a login for github.com; this page is g1thub.com.');
    expect(screen.queryByText(/No logins/)).toBeNull();
    expect(screen.queryByRole('button', { name: /Fill/ })).toBeNull();
    expect(alert.querySelector('button, a, input')).toBeNull();
  });

  it('shows a weak lookalike as a calm notice, not as an alert', async () => {
    await open(readyView([], { vaults: [only(weak('amazon.de'))] }));
    expect(document.querySelector('.lookalike')).toBeNull();
    expect(screen.getByRole('alert').textContent).toBe('');
    expect(screen.getByRole('status').textContent).toBe('You saved a login for amazon.de, not for this site.');
    const notice = screen.getByText('You saved a login for amazon.de, not for this site.');
    expect(notice.className).toBe('notice lookalike-weak');
    expect(screen.queryByText(/No logins/)).toBeNull();
    expect(screen.queryByText(/This is not/)).toBeNull();
  });

  it('shows the punycode of a confusable host in the warning, and markup as text', async () => {
    const homograph = { origin: 'https://xn--gthub-n2e.com', scheme: 'https' as const, host: 'xn--gthub-n2e.com',
      port: 443 };
    await open(readyView([], { page: homograph, vaults: [only(strong('github.com'))] }));
    expect(document.querySelector('.lookalike')!.textContent).toContain(
      'this page is g\u0456thub.com (xn--gthub-n2e.com).');
    document.body.innerHTML = '';
    await open(readyView([], { vaults: [only(strong('<img src=x onerror=alert(1)>'))] }));
    expect(document.querySelector('img')).toBeNull();
  });

  it('names each imitated site once across vaults, strong first, and never beside logins', async () => {
    await open(readyView([], { vaults: [only(weak('example.net'), [], A), only(weak('example.org'), [], 'b'),
      only(strong('example.org'), [], 'c')] }));
    expect([...document.querySelectorAll('.lookalike')].map((a) => a.textContent)).toEqual([
      expect.stringContaining('This is not example.org.')]);
    expect(screen.getByText('You saved a login for example.net, not for this site.')).toBeTruthy();
    expect(screen.queryByText('You saved a login for example.org, not for this site.')).toBeNull();
    document.body.innerHTML = '';
    await open(readyView([], { vaults: [only(null, [candidate()]), only(strong('example.org'), [], 'b')] }));
    expect(document.querySelector('.lookalike')).toBeNull();
    expect(screen.getByRole('alert').textContent).toBe('');
    expect(screen.getByText('Example')).toBeTruthy();
  });

  it('says why a page gets no candidates', async () => {
    await open(readyView([], { page: null, pageProblem: 'unsupported' }));
    expect(screen.getByText('Hatchlock fills only on http and https pages.')).toBeTruthy();
  });

  it('disconnects after a confirmation', async () => {
    await open(readyView([candidate()]));
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect this browser' }));
    answer = () => ({ outcome: { kind: 'done', what: 'disconnected' }, view: { kind: 'unpaired' } });
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    await screen.findByText('This browser is disconnected from Hatchlock.');
    expect(requests.at(-1)).toEqual({ type: 'disconnect' });
  });

  it('a switch turned off on the options page: a friendly message and Open settings', async () => {
    await open(readyView([candidate({ hasTotp: true })]));
    answer = () => ({ outcome: { kind: 'failed', code: 'FILL_LOGINS_OFF' } });
    fireEvent.click(screen.getByRole('button', { name: 'Fill' }));
    await screen.findByText('Filling logins is turned off in the settings of this extension.');
    expect(close).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Open settings' }));
    expect(openSettings).toHaveBeenCalledTimes(1);
    answer = () => ({ outcome: { kind: 'failed', code: 'FILL_CODES_OFF' } });
    fireEvent.click(screen.getByRole('button', { name: 'Fill code' }));
    await screen.findByText('Filling one-time codes is turned off in the settings of this extension.');
  });
});

describe('settings link', () => {
  for (const view of [{ kind: 'locked' }, { kind: 'no-host' }, readyView([candidate()])] as View[]) {
    it(`${view.kind}: offers Settings, which opens the options page`, async () => {
      await open(view);
      fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
      expect(openSettings).toHaveBeenCalledTimes(1);
      expect(requests.map((r) => r.type)).toEqual(['view']);
    });
  }
});

describe('the action guard (click timing)', () => {
  let now: number;
  let focused: boolean;
  let timers: { at: number; fn: () => void }[];
  let focus: (f: boolean) => void;
  let input: () => void;

  async function openGuarded(view: View): Promise<void> {
    now = 1000;
    focused = true;
    timers = [];
    answer = (request) => (request.type === 'view' ? { view } : { outcome: { kind: 'copied', what: 'totp', period: 30,
      remaining: 17 } });
    document.body.innerHTML = '<main id="app"></main>';
    const popup = new Popup({ root: document.getElementById('app')!, tabId: 3, close, openSettings,
      guard: { delayMs: 600, now: () => now, focused: () => focused,
        later: (fn, ms) => timers.push({ at: now + ms, fn }),
        watchFocus: (fn) => {
          focus = (f) => {
            focused = f;
            fn(f);
          };
        },
        watchInput: (fn) => {
          input = fn;
        } },
      send: async (request) => {
        requests.push(request);
        return answer(request);
      } });
    await popup.start();
  }

  function advance(ms: number): void {
    now += ms;
    for (const t of timers.filter((t) => t.at <= now)) {
      timers.splice(timers.indexOf(t), 1);
      t.fn();
    }
  }

  const fill = (): HTMLButtonElement => screen.getByRole<HTMLButtonElement>('button', { name: 'Fill' });
  /** Unavailable: aria-disabled (it keeps the focus and is announced as unavailable), described by the reason. */
  const waiting = (b: HTMLButtonElement): boolean => {
    const off = b.getAttribute('aria-disabled') === 'true';
    expect((b.getAttribute('aria-describedby') ?? '').split(' ').includes('guard-hint')).toBe(off);
    return off;
  };
  const fills = (): Request[] => requests.filter((r) => r.type !== 'view');

  it('Fill, Fill code, the copy buttons and Disconnect are disabled and ignored for 600 ms after the list appears', async () => {
    await openGuarded(readyView([candidate({ hasTotp: true })]));
    for (const name of ['Fill', 'Fill code', 'Copy username', 'Copy password', 'Copy code',
      'Disconnect this browser']) {
      const b = screen.getByRole<HTMLButtonElement>('button', { name });
      expect(waiting(b), name).toBe(true);
      // a click on the unavailable button does nothing
      fireEvent.click(b);
    }
    expect(fills()).toEqual([]);
    advance(599);
    expect(waiting(fill())).toBe(true);
    advance(1);
    expect(waiting(fill())).toBe(false);
    fireEvent.click(fill());
    expect(fills()).toEqual([{ type: 'fill', instance: A, ref: 'ref-1', confirmed: false }]);
  });

  it('Open <host> in a new tab is guarded like Fill: unavailable and ignored during the delay', async () => {
    await openGuarded(readyView([], { frameRefused: { reason: 'other-site', origin: 'https://login.idp.example',
      openable: true } }));
    const open = (): HTMLButtonElement => screen.getByRole<HTMLButtonElement>('button',
      { name: 'Open login.idp.example in a new tab' });
    expect(waiting(open())).toBe(true);
    fireEvent.click(open());
    expect(fills()).toEqual([]);
    advance(600);
    expect(waiting(open())).toBe(false);
    fireEvent.click(open());
    expect(fills()).toEqual([{ type: 'open-frame-tab' }]);
  });

  it('without the focus nothing is armed; regaining the focus restarts the time', async () => {
    await openGuarded(readyView([candidate()]));
    advance(1000);
    expect(waiting(fill())).toBe(false);
    focus(false);
    expect(waiting(fill())).toBe(true);
    fireEvent.click(fill());
    focus(true);
    fireEvent.click(fill());
    advance(300);
    fireEvent.click(fill());
    expect(fills()).toEqual([]);
    advance(300);
    fireEvent.click(fill());
    expect(fills()).toHaveLength(1);
  });

  it('a re-render (the confirmation of a site match) restarts the time', async () => {
    await openGuarded(readyView([candidate({ match: 'site', matchedHost: 'login.example.com' })]));
    advance(600);
    fireEvent.click(fill());
    // the confirmation appeared: its Fill waits again
    expect(waiting(fill())).toBe(true);
    fireEvent.click(fill());
    expect(fills()).toEqual([]);
    advance(600);
    fireEvent.click(fill());
    expect(fills()).toEqual([{ type: 'fill', instance: A, ref: 'ref-1', confirmed: true }]);
  });

  it('clicking on and on while disabled never gets through: each input restarts the time', async () => {
    await openGuarded(readyView([candidate()]));
    for (let i = 0; i < 10; i++) {
      advance(400);
      input(); // pointerdown, keydown
      fireEvent.click(fill());
    }
    expect(waiting(fill())).toBe(true);
    expect(fills()).toEqual([]);
    advance(600);
    expect(waiting(fill())).toBe(false);
    input(); // once armed, input does not restart the time
    fireEvent.click(fill());
    expect(fills()).toHaveLength(1);
  });

  it('actions that do not touch the page are not delayed (Settings)', async () => {
    await openGuarded(readyView([candidate()]));
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    expect(openSettings).toHaveBeenCalled();
  });

  it('Save, Generate and Confirm wait 600 ms like Fill', async () => {
    await openGuarded(readyView([]));
    answer = (request) => request.type === 'save' ? { outcome: { kind: 'proposal', proposal: {
      instance: A, token: 'T'.repeat(22), kind: 'save', action: 'create', title: 'example.com', username: 'ann',
      host: 'example.com', lookalike: null } } } : {};
    for (const name of ['Save this login', 'Generate a password for this site']) {
      const b = screen.getByRole<HTMLButtonElement>('button', { name });
      expect(waiting(b), name).toBe(true);
      fireEvent.click(b);
    }
    expect(fills()).toEqual([]);
    advance(600);
    fireEvent.click(screen.getByRole('button', { name: 'Save this login' }));
    const confirm = await screen.findByRole<HTMLButtonElement>('button', { name: 'Confirm' });
    expect(waiting(confirm)).toBe(true);
    fireEvent.click(confirm);
    expect(fills()).toEqual([{ type: 'save', instance: A }]);
    advance(600);
    fireEvent.click(confirm);
    expect(fills()).toEqual([{ type: 'save', instance: A },
      { type: 'write-confirm', instance: A, token: 'T'.repeat(22) }]);
  });
});

describe('save and generate', () => {
  const proposal = (over: Record<string, unknown> = {}) => ({ instance: A, token: 'T'.repeat(22), kind: 'save',
    action: 'create', title: 'example.com', username: 'ann', host: 'example.com', lookalike: null, ...over });

  it('shows the proposal with the target, confirms it, and says what was saved', async () => {
    answer = (request) => request.type === 'save' ? { outcome: { kind: 'proposal',
      proposal: proposal({ action: 'update', title: 'Example <b>' }) as never } }
      : request.type === 'write-confirm' ? { outcome: { kind: 'done', what: 'updated' } } : {};
    await open(readyView([candidate()]));
    fireEvent.click(screen.getByRole('button', { name: 'Save this login' }));
    await screen.findByText('Save the new password into “Example <b>” (ann) on example.com?');
    expect(document.querySelector('b')).toBeNull();
    expect(screen.getByText(/stays in Hatchlock as the newest previous password \(Hatchlock keeps 5\)/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    await screen.findByText('The new password is saved in Hatchlock. The old one is now the newest previous password.');
    expect(screen.queryByRole('button', { name: 'Confirm' })).toBeNull();
  });

  it('cancels a proposal', async () => {
    answer = (request) => request.type === 'save' ? { outcome: { kind: 'proposal', proposal: proposal() as never } }
      : request.type === 'write-cancel' ? { outcome: { kind: 'done', what: 'cancelled' } } : {};
    await open(readyView([]));
    fireEvent.click(screen.getByRole('button', { name: 'Save this login' }));
    await screen.findByText('Save a new login “example.com” for ann on example.com?');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Confirm' })).toBeNull());
    expect(requests.at(-1)).toEqual({ type: 'write-cancel', instance: A, token: 'T'.repeat(22) });
  });

  it('opens the generate form with the suggested username and the app defaults, and sends the options', async () => {
    answer = (request) => request.type === 'generate-prepare' ? { outcome: { kind: 'generate-form', username: 'ann@x.example' } }
      : request.type === 'generate' ? { outcome: { kind: 'proposal', proposal: proposal({ kind: 'generate' }) as never } } : {};
    await open(readyView([]));
    fireEvent.click(screen.getByRole('button', { name: 'Generate a password for this site' }));
    const user = await screen.findByLabelText<HTMLInputElement>('Username');
    expect(user.value).toBe('ann@x.example');
    expect(screen.getByLabelText<HTMLInputElement>('Length').value).toBe('32');
    expect(screen.getByLabelText<HTMLInputElement>('Number of words').value).toBe('6');
    for (const name of ['Lower case', 'Upper case', 'Digits', 'Symbols']) {
      expect(screen.getByLabelText<HTMLInputElement>(name).checked, name).toBe(true);
    }
    fireEvent.input(user, { target: { value: 'carl' } });
    fireEvent.click(screen.getByLabelText('Symbols'));
    fireEvent.change(screen.getByLabelText('Length'), { target: { value: '20' } });
    fireEvent.click(screen.getByRole('button', { name: 'Generate' }));
    await screen.findByText(/Create the login “example.com” for ann on example.com with a new password/);
    expect(requests.at(-1)).toEqual({ type: 'generate', instance: A, username: 'carl',
      options: { mode: 'characters', length: 20, classes: 'lud' } });
  });

  it('sends words, and refuses options the app would refuse', async () => {
    answer = (request) => request.type === 'generate-prepare' ? { outcome: { kind: 'generate-form', username: '' } } : {};
    await open(readyView([]));
    fireEvent.click(screen.getByRole('button', { name: 'Generate a password for this site' }));
    await screen.findByLabelText('Username');
    fireEvent.change(screen.getByLabelText('Length'), { target: { value: '7' } });
    fireEvent.click(screen.getByRole('button', { name: 'Generate' }));
    await screen.findByText('Choose 8 to 128 characters with at least one kind, or 5 to 10 words.');
    expect(requests.filter((r) => r.type === 'generate')).toEqual([]);
    fireEvent.click(screen.getByLabelText('Words (passphrase)'));
    fireEvent.click(screen.getByRole('button', { name: 'Generate' }));
    expect(requests.at(-1)).toEqual({ type: 'generate', instance: A, username: '', options: { mode: 'words', words: 6 } });
  });

  it('explains refusals: no write scope (with Open Hatchlock), a lookalike naming the site, a saved login not filled', () => {
    expect(messageOf('NO_WRITE')).toContain('Allow it in the Hatchlock app');
    expect(messageOf('LOOKALIKE', undefined, 'github.com')).toBe('This page imitates github.com. Nothing was saved.');
    expect(messageOf('GENERATED_NOT_FILLED')).toContain('saved in Hatchlock');
  });

  it('offers no save or generate where the page has no vault to save to', async () => {
    await open(readyView([], { vaults: [] }));
    expect(screen.queryByRole('button', { name: 'Save this login' })).toBeNull();
  });
});

describe('Search in Hatchlock', () => {
  const strongOnly = { instance: A, vault: 'Personal', candidates: [], truncated: false,
    lookalike: { host: 'github.com', kind: 'strong' as const } };

  it('offers a search in the app on a page without logins, and says what happens next', async () => {
    await open(readyView([]));
    expect(screen.getByText(/Choose it in the Hatchlock app; only that login comes back here/)).toBeTruthy();
    answer = () => ({ outcome: { kind: 'done', what: 'picking' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search in Hatchlock' }));
    await screen.findByText('Choose the login in the Hatchlock app. Then open Hatchlock here again to fill it.');
    expect(requests.at(-1)).toEqual({ type: 'pick', instance: A });
  });

  it('names the vault when several are open, and is not offered beside logins', async () => {
    await open(readyView([], { vaults: [
      { instance: A, vault: 'Personal', candidates: [], truncated: false, lookalike: null },
      { instance: 'fedcba9876543210', vault: 'Work', candidates: [], truncated: false, lookalike: null }] }));
    expect(screen.getByRole('button', { name: 'Search in Personal' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Search in Work' })).toBeTruthy();
    await open(readyView([candidate()]));
    expect(screen.queryByRole('button', { name: /Search in/ })).toBeNull();
  });

  it('is never offered on a page that imitates a saved site', async () => {
    await open(readyView([], { vaults: [strongOnly] }));
    expect(screen.queryByRole('button', { name: /Search in/ })).toBeNull();
  });

  it('shows the login chosen in the app, marked, and fills it with one click', async () => {
    await open(readyView([candidate({ match: 'picked', title: 'Old domain' })]));
    expect(screen.getByText('Chosen in Hatchlock')).toBeTruthy();
    answer = () => ({ outcome: { kind: 'done', what: 'filled' } });
    fireEvent.click(screen.getByRole('button', { name: 'Fill' }));
    await waitFor(() => expect(close).toHaveBeenCalled());
    expect(requests.at(-1)).toEqual({ type: 'fill', instance: A, ref: 'ref-1', confirmed: false });
  });

  it('explains that another choice waits in the app, with Open Hatchlock', () => {
    expect(messageOf('PICK_BUSY')).toBe('Hatchlock is waiting for a choice for another page. Choose or cancel it there first.');
    expect(messageOf('PICK_LOOKALIKE')).toBe('This page imitates a saved site. Hatchlock offers no login here.');
  });
});

describe('the password check of a login', () => {
  it('shows a text badge per flag and opens the check in the app', async () => {
    await open(readyView([candidate({ health: ['weak', 'reused', 'old', 'breached'] })]));
    const list = screen.getByRole('list', { name: 'Password health' });
    expect([...list.querySelectorAll('li')].map((li) => li.textContent)).toEqual(['Weak password', 'Used elsewhere',
      'Over a year old', 'Found in a leak']);
    answer = () => ({ outcome: { kind: 'done', what: 'health-shown' } });
    fireEvent.click(screen.getByRole('button', { name: 'Open in Hatchlock' }));
    await screen.findByText('Asked Hatchlock to show its password check for this login.');
    expect(requests.at(-1)).toEqual({ type: 'open-health', instance: A, ref: 'ref-1' });
  });

  it('shows nothing for a login without a finding or with re-prompt', async () => {
    await open(readyView([candidate(), candidate({ ref: 'ref-2', reprompt: true, health: ['weak'] })]));
    expect(screen.queryByRole('list', { name: 'Password health' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Open in Hatchlock' })).toBeNull();
  });

  it('says when the app could not check the passwords', async () => {
    await open(readyView([candidate()], { vaults: [{ instance: A, vault: 'Personal', candidates: [candidate()],
      truncated: false, lookalike: null, healthUnavailable: true }] }));
    expect(screen.getByText('Passwords not checked: open Check passwords in Hatchlock.')).toBeTruthy();
  });

  it('says why the app could not be opened', async () => {
    await open(readyView([candidate({ health: ['old'] })]));
    answer = () => ({ outcome: { kind: 'failed', code: 'RATE_LIMITED' } });
    fireEvent.click(screen.getByRole('button', { name: 'Open in Hatchlock' }));
    await waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent ?? '').not.toBe(''));
  });
});

describe('cards and identities (concept 5.7)', () => {
  const visa = { instance: A, ref: 'c1', kind: 'card' as const, title: 'Visa private', brand: 'Visa', last4: '1111',
    reprompt: false };
  const corporate = { instance: A, ref: 'c2', kind: 'card' as const, title: 'Corporate', brand: '', last4: '',
    reprompt: true };
  const home = { instance: A, ref: 'i1', kind: 'identity' as const, title: 'Home', brand: '', last4: '',
    reprompt: false };

  function withItems(): View {
    return readyView([], { vaults: [{ instance: A, vault: 'Personal', candidates: [], truncated: false,
      lookalike: null, cards: [visa, corporate], identities: [home] }] });
  }

  it('lists cards and identities under their own headings, display data only', async () => {
    await open(withItems());
    expect(screen.getByRole('heading', { name: 'Payment cards' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Identities' })).toBeTruthy();
    expect(screen.getByText('Visa ending in 1111')).toBeTruthy();
    expect(screen.getAllByText('Protected')).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: 'Fill' })).toHaveLength(3);
  });

  it('Fill sends only the item\'s ref, and the popup closes after the fill', async () => {
    await open(withItems());
    answer = () => ({ outcome: { kind: 'done', what: 'filled' } });
    const fill = screen.getAllByRole('button', { name: 'Fill' })[2]!;
    expect((fill.getAttribute('aria-describedby') ?? '').length).toBeGreaterThan(0);
    fireEvent.click(fill);
    await waitFor(() => expect(close).toHaveBeenCalled());
    expect(requests.at(-1)).toEqual({ type: 'fill-item', instance: A, ref: 'i1', confirmed: false });
  });

  it('says why a fill was refused, and offers the app or the settings where they help', async () => {
    await open(withItems());
    answer = () => ({ outcome: { kind: 'failed', code: 'ITEM_REPROMPT' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Fill' })[1]!);
    await screen.findByText(/master passphrase in the Hatchlock app/);
    expect(screen.getByRole('button', { name: 'Open Hatchlock' })).toBeTruthy();
    answer = () => ({ outcome: { kind: 'failed', code: 'CARDS_OFF' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Fill' })[0]!);
    await screen.findByText('Filling cards is turned off in the settings of this extension.');
    expect(screen.getByRole('button', { name: 'Open settings' })).toBeTruthy();
    for (const code of ['NO_VALUE', 'NO_FORM_FIELDS', 'FORM_CHOOSE', 'CARD_NOT_SECURE', 'ITEM_LOOKALIKE',
      'IDENTITIES_OFF']) {
      expect(messageOf(code), code).not.toMatch(/could not do this/);
    }
  });

  it('names the parts the form receives, and asks a second time for an identity\'s address and birth date', async () => {
    const view = readyView([], { vaults: [{ instance: A, vault: 'Personal', candidates: [], truncated: false,
      lookalike: null, cards: [visa], identities: [home] }],
    formParts: { card: ['cc-number', 'cc-exp-month', 'cc-exp-year'], identity: ['given-name', 'email', 'postal-code',
      'bday'] } });
    await open(view);
    expect(screen.getByText('This form receives: card number, expiry.')).toBeTruthy();
    expect(screen.getByText('This form receives: name, e-mail, address, birth date.')).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: 'Fill' })[1]!);
    expect(requests.filter((r) => r.type === 'fill-item')).toEqual([]);
    expect(screen.getByText('Also fill your address, birth date into this page?')).toBeTruthy();
    answer = () => ({ outcome: { kind: 'done', what: 'filled' } });
    const confirm = screen.getAllByRole('button', { name: 'Fill' }).find((b) => b.dataset.focus === 'confirm-fill-item')!;
    expect(confirm.getAttribute('aria-describedby')).toContain('-confirm');
    fireEvent.click(confirm);
    await waitFor(() => expect(close).toHaveBeenCalled());
    expect(requests.at(-1)).toEqual({ type: 'fill-item', instance: A, ref: 'i1', confirmed: true });
  });

  it('a card is filled on one click here (the app asks for its own click)', async () => {
    await open(readyView([], { vaults: [{ instance: A, vault: 'Personal', candidates: [], truncated: false,
      lookalike: null, cards: [visa] }], formParts: { card: ['cc-number', 'cc-csc'], identity: [] } }));
    answer = () => ({ outcome: { kind: 'failed', code: 'CARD_CONFIRM' } });
    fireEvent.click(screen.getByRole('button', { name: 'Fill' }));
    await screen.findByText(/allow this card in the app/);
    expect(requests.at(-1)).toEqual({ type: 'fill-item', instance: A, ref: 'c1', confirmed: false });
  });

  it('on an http page: says it is not secure and every identity fill needs the second click', async () => {
    const http = { origin: 'http://example.com', scheme: 'http' as const, host: 'example.com', port: 80 };
    await open(readyView([], { page: http, vaults: [{ instance: A, vault: 'Personal', candidates: [], truncated: false,
      lookalike: null, identities: [home] }], formParts: { card: [], identity: ['given-name', 'email'] } }));
    expect(screen.getAllByText(/This page is not secure/).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: 'Fill' }));
    expect(screen.getByText('Fill this identity into a page that is not secure?')).toBeTruthy();
  });

  it('shows the weak lookalike notice and the limit of ten with the items', async () => {
    await open(readyView([], { vaults: [{ instance: A, vault: 'Personal', candidates: [], truncated: false,
      lookalike: { host: 'shop.com', kind: 'weak' }, itemsTruncated: true, cards: [visa] }],
    formParts: { card: ['cc-number'], identity: [] } }));
    const section = screen.getByRole('region', { name: 'Payment cards' });
    expect(section.textContent).toContain('shop.com');
    expect(section.textContent).toContain('cannot be filled from the browser');
  });

  it('shows nothing of them without items', async () => {
    await open(readyView([candidate()]));
    expect(screen.queryByRole('heading', { name: 'Payment cards' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Identities' })).toBeNull();
  });
});

describe('logins inside a frame (concept 6.6)', () => {
  it('names the frame of another site whose login form is not filled, and offers nothing for it', async () => {
    await open(readyView([], { frameRefused: { reason: 'other-site', origin: 'https://login.idp.example' } }));
    const notice = screen.getByText((_, node) => node?.tagName === 'P' && node.textContent === 'This page embeds a '
      + 'login form of login.idp.example. Hatchlock fills only on the page itself or in frames of the same site.');
    // the host set off as such (monospace), not as part of the sentence
    expect(notice.querySelector('.host')?.textContent).toBe('login.idp.example');
    expect(screen.queryByRole('button', { name: /new tab/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Fill' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Copy/ })).toBeNull();
  });

  it('shows the frame\'s host as text, in its Unicode form with the punycode', async () => {
    await open(readyView([], { frameRefused: { reason: 'other-site', origin: 'https://xn--bcher-kva.example' } }));
    expect(screen.getByText(/bücher\.example/)).toBeTruthy();
  });

  it('shows the whole origin for an http frame or one on another port than the default', async () => {
    for (const [origin, shown] of [
      ['http://bank.example', 'http://bank.example'],
      ['https://bank.example:8443', 'https://bank.example:8443'],
      ['http://bank.example:8443', 'http://bank.example:8443'],
      ['https://bank.example', 'bank.example'],
      ['http://xn--bcher-kva.example:8080', 'http://bücher.example:8080 (http://xn--bcher-kva.example:8080)'],
    ] as const) {
      expect(frameSiteText(origin), origin).toBe(shown);
    }
    await open(readyView([], { frameRefused: { reason: 'other-site', origin: 'http://bank.example:8443',
      openable: true } }));
    const b = screen.getByRole('button', { name: 'Open http://bank.example:8443 in a new tab' });
    expect(b.querySelector('.host')?.textContent).toBe('http://bank.example:8443');
    expect(document.querySelector('.notice p .host')?.textContent).toBe('http://bank.example:8443');
  });

  it('offers to open the frame of another site in a new tab, naming its host, and sends no address', async () => {
    await open(readyView([], { frameRefused: { reason: 'other-site', origin: 'https://login.idp.example', openable: true } }));
    answer = () => ({ outcome: { kind: 'done', what: 'tab-opened' } });
    fireEvent.click(screen.getByRole('button', { name: 'Open login.idp.example in a new tab' }));
    await screen.findByText('Opened in a new tab. Fill the login there.');
    expect(requests.at(-1)).toEqual({ type: 'open-frame-tab' });
  });

  it('names the frame\'s host on the button in its Unicode form with the punycode', async () => {
    await open(readyView([], { frameRefused: { reason: 'other-site', origin: 'https://xn--bcher-kva.example', openable: true } }));
    expect(screen.getByRole('button', { name: 'Open bücher.example (xn--bcher-kva.example) in a new tab' }))
      .toBeTruthy();
  });

  it('offers no new tab for a frame without an http or https address of its own, or a sandboxed one', async () => {
    await open(readyView([], { frameRefused: { reason: 'other-site', origin: 'https://login.idp.example' } }));
    expect(screen.queryByRole('button', { name: /new tab/ })).toBeNull();
    await open(readyView([], { frameRefused: { reason: 'sandboxed' } }));
    expect(screen.queryByRole('button', { name: /new tab/ })).toBeNull();
  });

  it('says when the new tab could not be opened', async () => {
    await open(readyView([], { frameRefused: { reason: 'other-site', origin: 'https://login.idp.example', openable: true } }));
    answer = () => ({ outcome: { kind: 'failed', code: 'TAB_NOT_OPENED' } });
    fireEvent.click(screen.getByRole('button', { name: 'Open login.idp.example in a new tab' }));
    await screen.findByText('The new tab could not be opened.');
  });

  it('says when the page\'s login form is in a frame that is never filled', async () => {
    await open(readyView([], { frameRefused: { reason: 'sandboxed' } }));
    expect(screen.getByText(/in a frame that Hatchlock does not fill/)).toBeTruthy();
  });

  it('explains a refused frame at the fill', () => {
    expect(messageOf('FRAME_REFUSED')).toBe('This frame is of another site, sandboxed or has no address of its own. Nothing was filled.');
  });
});
