// @vitest-environment jsdom
// Accessibility of the popup and the options page, in English and in German: axe-core (WCAG 2.0-2.2 A and AA rules;
// contrast is checked in test/contrast.test.ts, jsdom has no layout), the German texts as the browser would show
// them, the live regions, the focus across re-renders, and the unavailable state of the guarded buttons.
import { fireEvent, screen, waitFor } from '@testing-library/dom';
import axe from 'axe-core';
import { describe, expect, it } from 'vitest';
import { OptionsPage, type OptionsPageOptions } from '../src/options/app';
import { Popup, type ActionGuard } from '../src/popup/app';
import { t, uiLanguage, useMessages } from '../src/shared/i18n';
import type { CandidateView, LookalikeView, Request, Response, View } from '../src/shared/messages';
import { DEFAULT_SETTINGS, SETTINGS_KEY, type SettingsArea } from '../src/shared/settings';
import { LOCALES, catalog, getMessage, type Locale } from './catalog';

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

const strong: LookalikeView = { host: 'github.com', kind: 'strong' };
const weak: LookalikeView = { host: 'amazon.de', kind: 'weak' };

/** A clock the tests move by hand (the action guard). */
interface Clock {
  now: number;
  readonly timers: { at: number; fn: () => void }[];
  advance(ms: number): void;
}

function clock(): Clock {
  const c: Clock = {
    now: 0,
    timers: [],
    advance(ms) {
      c.now += ms;
      for (const timer of c.timers.filter((x) => x.at <= c.now)) {
        c.timers.splice(c.timers.indexOf(timer), 1);
        timer.fn();
      }
    },
  };
  return c;
}

/** The page as main.ts sets it up: the language and title of the catalog in use, the main landmark. */
function setUpDocument(locale: Locale, title: string): HTMLElement {
  useMessages(getMessage(locale));
  document.documentElement.lang = uiLanguage();
  document.title = title;
  document.body.innerHTML = '<main id="app"></main>';
  return document.getElementById('app')!;
}

async function openPopup(locale: Locale, view: View, answer: (r: Request) => Response = () => ({}),
  time: Clock | null = null): Promise<Request[]> {
  const root = setUpDocument(locale, 'Hatchlock');
  const requests: Request[] = [];
  const guard: ActionGuard = time === null
    ? { delayMs: 0, now: () => 0, focused: () => true, later: () => undefined, watchFocus: () => undefined,
      watchInput: () => undefined }
    : { delayMs: 600, now: () => time.now, focused: () => true,
      later: (fn, ms) => time.timers.push({ at: time.now + ms, fn }), watchFocus: () => undefined,
      watchInput: () => undefined };
  const popup = new Popup({ root, tabId: 1, close: () => undefined, openSettings: () => undefined, guard,
    send: async (request) => {
      requests.push(request);
      return request.type === 'view' ? { view } : answer(request);
    } });
  await popup.start();
  return requests;
}

function settingsArea(): SettingsArea {
  const items: Record<string, unknown> = {};
  return {
    get: async (key) => (key in items ? { [key]: items[key] } : {}),
    set: async (next) => {
      Object.assign(items, structuredClone(next));
    },
  };
}

async function openOptions(locale: Locale, over: Partial<OptionsPageOptions> = {}): Promise<void> {
  const root = setUpDocument(locale, 'Hatchlock');
  document.title = t('options_title');
  const page = new OptionsPage({ root, doc: document, area: settingsArea(),
    permissions: { contains: async () => false, request: async () => false, remove: async () => true },
    send: async () => ({ outcome: { kind: 'done', what: 'disconnected' } }),
    commands: async () => [{ name: '_execute_action', shortcut: 'Alt+Shift+H' }], target: 'chrome',
    openShortcuts: async () => undefined, ...over });
  await page.start();
}

async function violations(): Promise<string[]> {
  const result = await axe.run(document.documentElement, {
    runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'] },
    rules: { 'color-contrast': { enabled: false } },
  });
  return result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
}

/** No catalog key shows as text: every text came from the catalog of the language. */
function expectNoRawKeys(): void {
  const text = document.body.textContent ?? '';
  for (const key of Object.keys(catalog('en')).filter((k) => k.includes('_'))) {
    expect(text, key).not.toContain(key);
  }
}

const POPUP_STATES: readonly [string, View][] = [
  ['not running', { kind: 'not-running' }],
  ['locked', { kind: 'locked' }],
  ['no host', { kind: 'no-host' }],
  ['host failed', { kind: 'host-failed' }],
  ['unpaired', { kind: 'unpaired' }],
  ['pairing', { kind: 'pairing', expires: 'x', attemptsLeft: 3 }],
  ['revoked', { kind: 'revoked' }],
  ['rogue', { kind: 'rogue' }],
  ['no access', { kind: 'no-access' }],
  ['error', { kind: 'error', code: 'TIMEOUT' }],
  ['logins', readyView([candidate({ hasTotp: true, reprompt: true }),
    candidate({ ref: 'ref-2', title: '', username: '', match: 'site', matchedHost: 'login.example.com' })],
  { locked: 2, noAccess: 1 })],
  ['two vaults', readyView([], { vaults: [
    { instance: A, vault: 'Personal', candidates: [candidate()], truncated: true, lookalike: null },
    { instance: 'b', vault: 'Work', candidates: [candidate({ instance: 'b', match: 'site', matchedHost: 'a.example.com' })],
      truncated: false, lookalike: null }] })],
  ['no logins, http', readyView([], { page: { ...page, scheme: 'http', port: 80, origin: 'http://example.com' } })],
  ['strong lookalike', readyView([], { vaults: [{ instance: A, vault: 'Personal', candidates: [], truncated: false,
    lookalike: strong }] })],
  ['weak lookalike', readyView([], { vaults: [{ instance: A, vault: 'Personal', candidates: [], truncated: false,
    lookalike: weak }] })],
  ['lookup problem', readyView([], { lookupProblem: 'CONFIRM_IN_APP' })],
  ['code offer after a fill', readyView([candidate({ hasTotp: true }), candidate({ ref: 'ref-2', title: '', username: '',
    hasTotp: true })], { codeOffer: { instance: A, ref: 'ref-1' } })],
  ['code offer, no username', readyView([candidate({ hasTotp: true, username: '' })],
    { codeOffer: { instance: A, ref: 'ref-1' } })],
  ['unsupported page', readyView([], { page: null, pageProblem: 'unsupported' })],
  ['passwords not checked', readyView([candidate()], { vaults: [{ instance: A, vault: 'Personal',
    candidates: [candidate()], truncated: false, lookalike: null, healthUnavailable: true }] })],
  ['password check badges', readyView([candidate({ health: ['weak', 'reused', 'old', 'breached'], hasTotp: true }),
    candidate({ ref: 'ref-2', title: '', username: '', match: 'site', matchedHost: 'login.example.com',
      health: ['old'] })])],
  ['cards and identities', readyView([], { vaults: [{ instance: A, vault: 'Personal', candidates: [], truncated: false,
    lookalike: null, itemsTruncated: true,
    cards: [{ instance: A, ref: 'c1', kind: 'card', title: 'Visa private', brand: 'Visa', last4: '1111', reprompt: false },
      { instance: A, ref: 'c2', kind: 'card', title: '', brand: '', last4: '', reprompt: true }],
    identities: [{ instance: A, ref: 'i1', kind: 'identity', title: 'Home', brand: '', last4: '', reprompt: false }] }],
  formParts: { card: ['cc-number', 'cc-exp'], identity: ['given-name', 'email', 'postal-code'] } })],
  ['identities on an http page with a weak lookalike', readyView([], { page: { ...page, scheme: 'http', port: 80,
    origin: 'http://example.com' }, vaults: [{ instance: A, vault: 'Personal', candidates: [], truncated: false,
    lookalike: weak, identities: [{ instance: A, ref: 'i1', kind: 'identity', title: 'Home', brand: '', last4: '',
      reprompt: false }] }], formParts: { card: [], identity: ['given-name', 'email'] } })],
  ['cards and identities with logins, two vaults', readyView([], { vaults: [
    { instance: A, vault: 'Personal', candidates: [candidate()], truncated: false, lookalike: null,
      cards: [{ instance: A, ref: 'c1', kind: 'card', title: 'Visa', brand: 'Visa', last4: '1111', reprompt: false }] },
    { instance: 'b', vault: 'Work', candidates: [], truncated: false, lookalike: null,
      cards: [{ instance: 'b', ref: 'c2', kind: 'card', title: 'Corporate', brand: '', last4: '2222', reprompt: true }],
      identities: [{ instance: 'b', ref: 'i1', kind: 'identity', title: 'Office', brand: '', last4: '',
        reprompt: false }] }] })],
];

describe('popup: axe finds nothing in any state, in either language', () => {
  for (const locale of LOCALES) {
    for (const [name, view] of POPUP_STATES) {
      it(`${locale}: ${name}`, async () => {
        await openPopup(locale, view);
        expect(document.documentElement.lang).toBe(locale);
        expect(await violations()).toEqual([]);
        expectNoRawKeys();
      });
    }

    it(`${locale}: a wrong pairing code, the site confirmation, the disconnect confirmation, waiting buttons`,
      async () => {
        const time = clock();
        await openPopup(locale, readyView([candidate({ match: 'site', matchedHost: 'login.example.com' })]),
          () => ({}), time);
        // the guarded buttons wait: still valid while unavailable
        expect(await violations()).toEqual([]);
        time.advance(600);
        fireEvent.click(screen.getByRole('button', { name: t('action_fill') }));
        expect(await violations()).toEqual([]);
        fireEvent.click(screen.getByRole('button', { name: t('action_disconnectBrowser') }));
        expect(await violations()).toEqual([]);
        await openPopup(locale, { kind: 'pairing', expires: 'x', attemptsLeft: 3 }, () => ({
          outcome: { kind: 'failed', code: 'WRONG_CODE', attemptsLeft: 2 },
          view: { kind: 'pairing', expires: 'x', attemptsLeft: 2 } }));
        const input = screen.getByLabelText(t('pairing_codeLabel'));
        fireEvent.input(input, { target: { value: '111111' } });
        fireEvent.submit(input.closest('form')!);
        await waitFor(() => expect(screen.getByLabelText(t('pairing_codeLabel')).getAttribute('aria-invalid'))
          .toBe('true'));
        expect(await violations()).toEqual([]);
      });

    it(`${locale}: a copied code with its countdown, and its expiry`, async () => {
      const time = clock();
      await openPopup(locale, readyView([candidate({ hasTotp: true })]), (r) => r.type === 'copy'
        ? { outcome: { kind: 'copied', what: r.what, ...(r.what === 'totp' ? { period: 30, remaining: 2 } : {}) } }
        : {}, time);
      time.advance(600);
      fireEvent.click(screen.getByRole('button', { name: t('action_copyCode') }));
      await screen.findByText(t('notice_copiedCode'));
      expect(screen.getByText(t('code_validFor', { seconds: 2 }))).toBeTruthy();
      expect(await violations()).toEqual([]);
      expectNoRawKeys();
      time.advance(2000);
      expect(screen.getAllByText(t('code_expired')).length).toBeGreaterThan(0);
      expect(await violations()).toEqual([]);
      time.advance(600);
      fireEvent.click(screen.getByRole('button', { name: t('action_copyPassword') }));
      await screen.findByText(t('notice_copiedPassword'));
      expect(await violations()).toEqual([]);
      expectNoRawKeys();
    });

    it(`${locale}: a fill whose code the app copied, and one whose code it did not`, async () => {
      const time = clock();
      let copied = true;
      await openPopup(locale, readyView([candidate({ hasTotp: true })]), (r) => r.type === 'fill'
        ? { outcome: { kind: 'done', what: 'filled', code: copied ? { copied: true, period: 30, remaining: 9 }
          : { copied: false, code: 'CONFIRM_IN_APP' } } }
        : {}, time);
      time.advance(600);
      fireEvent.click(screen.getByRole('button', { name: t('action_fill') }));
      await screen.findByText(t('notice_filledCodeCopied'));
      expect(screen.getByText(t('code_validFor', { seconds: 9 }))).toBeTruthy();
      expect(await violations()).toEqual([]);
      expectNoRawKeys();
      copied = false;
      time.advance(600);
      fireEvent.click(screen.getByRole('button', { name: t('action_fill') }));
      await screen.findByText(t('notice_filledCodeNotCopied', { reason: t('err_confirmInApp') }));
      expect(screen.getByRole('alert').textContent).toContain(t('err_confirmInApp'));
      expect(await violations()).toEqual([]);
      expectNoRawKeys();
    });

    it(`${locale}: the confirmation of a copy for a site match`, async () => {
      const time = clock();
      await openPopup(locale, readyView([candidate({ match: 'site', matchedHost: 'login.example.com', hasTotp: true })]),
        () => ({}), time);
      time.advance(600);
      fireEvent.click(screen.getByRole('button', { name: t('action_copyCode') }));
      expect(screen.getByText(t('confirm_copyCode', { from: 'login.example.com', to: 'example.com' }))).toBeTruthy();
      expect(await violations()).toEqual([]);
      expectNoRawKeys();
    });

    it(`${locale}: the generate form and a proposal waiting for confirmation`, async () => {
      const time = clock();
      await openPopup(locale, readyView([candidate()]), (r) => r.type === 'generate-prepare'
        ? { outcome: { kind: 'generate-form', username: 'ann' } }
        : r.type === 'generate' ? { outcome: { kind: 'proposal', proposal: { instance: A, token: 'T'.repeat(22),
          kind: 'generate', action: 'update', title: 'Example', username: 'ann', host: 'example.com',
          lookalike: 'example.org' } } } : {}, time);
      expect(await violations()).toEqual([]);
      time.advance(600);
      fireEvent.click(screen.getByRole('button', { name: t('action_generate') }));
      await screen.findByLabelText(t('generate_username'));
      expect(await violations()).toEqual([]);
      expectNoRawKeys();
      time.advance(600);
      fireEvent.click(screen.getByRole('button', { name: t('action_generateSubmit') }));
      await screen.findByRole('button', { name: t('action_confirm') });
      expect(await violations()).toEqual([]);
      expectNoRawKeys();
    });
  }
});

describe('options page: axe finds nothing, in either language', () => {
  for (const locale of LOCALES) {
    it(`${locale}: the page, the refused permission, the disconnect confirmation`, async () => {
      await openOptions(locale);
      expect(document.documentElement.lang).toBe(locale);
      expect(await violations()).toEqual([]);
      expectNoRawKeys();
      fireEvent.click(screen.getByLabelText(t('switch_inlineMenu')));
      await screen.findByText(t('inline_denied'));
      expect(await violations()).toEqual([]);
      fireEvent.click(screen.getByRole('button', { name: t('action_disconnectBrowser') }));
      expect(await violations()).toEqual([]);
    });
  }
});

describe('German', () => {
  it('the popup speaks German: states, list, lookalike warning, pairing', async () => {
    await openPopup('de', { kind: 'locked' });
    expect(screen.getByText('Hatchlock ist gesperrt.')).toBeTruthy();
    expect(screen.getByText('Entsperren Sie es im Hatchlock-Tab. Diese Erweiterung fragt nie nach Ihrem '
      + 'Master-Passwort.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Hatchlock öffnen' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Einstellungen' })).toBeTruthy();

    await openPopup('de', readyView([candidate({ hasTotp: true, reprompt: true })], { locked: 2 }));
    for (const name of ['Ausfüllen', 'Code ausfüllen', 'Code kopieren', 'Kopplung dieses Browsers aufheben']) {
      expect(screen.getByRole('button', { name })).toBeTruthy();
    }
    expect(screen.getByText('Geschützt')).toBeTruthy();
    expect(screen.getByText('2 Tresore sind gesperrt.')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('1 Login für example.com.');

    await openPopup('de', readyView([], { page: { ...page, host: 'g1thub.com', origin: 'https://g1thub.com' },
      vaults: [{ instance: A, vault: 'Personal', candidates: [], truncated: false, lookalike: strong }] }));
    expect(document.querySelector('.lookalike')!.textContent).toBe('Das ist nicht github.com.Sie haben ein Login für '
      + 'github.com gespeichert; diese Seite ist g1thub.com. Hatchlock füllt hier nichts aus. Wenn Sie zu github.com '
      + 'möchten, geben Sie die Adresse selbst ein.');
    expect(screen.getByRole('alert').textContent).toContain('Das ist nicht github.com.');
    expect(screen.queryByText(/Keine Logins/)).toBeNull();

    await openPopup('de', { kind: 'pairing', expires: 'x', attemptsLeft: 1 });
    expect(screen.getByText('Prüfen Sie, dass Hatchlock diesen Browser nennt. Noch 1 Versuch.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Koppeln' })).toBeTruthy();
  });

  it('the options page speaks German', async () => {
    await openOptions('de');
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Hatchlock-Einstellungen');
    expect(document.title).toBe('Hatchlock-Einstellungen');
    for (const label of ['Logins ausfüllen', 'Einmalcodes ausfüllen', 'Menü in der Seite', 'Karten', 'Identitäten',
      'Automatisch (wie das System)', 'Dunkel', 'Hell']) {
      expect(screen.getByLabelText(label)).toBeTruthy();
    }
    expect(screen.getByText(/Hatchlock öffnen:/)).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Logins ausfüllen'));
    await screen.findByText('Gespeichert.');
    fireEvent.click(screen.getByRole('button', { name: 'Kopplung dieses Browsers aufheben' }));
    expect(screen.getByText('Kopplung dieses Browsers mit Hatchlock aufheben?')).toBeTruthy();
  });
});

describe('popup: announcements, focus and the unavailable state', () => {
  it('announces the state and a fresh notice politely, an error and a strong lookalike at once', async () => {
    await openPopup('en', readyView([candidate({ hasTotp: true })]), (r) => (r.type === 'copy'
      ? { outcome: { kind: 'copied', what: 'password' } } : { outcome: { kind: 'failed', code: 'FORM_HIDDEN' } }));
    expect(screen.getByRole('status').textContent).toBe('1 login for example.com.');
    fireEvent.click(screen.getByRole('button', { name: 'Copy password' }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Password copied — cleared in 20 s.'));
    fireEvent.click(screen.getByRole('button', { name: 'Fill' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(
      'The login form is hidden or covered on this page.'));
    // the visible notice is not a second live region
    expect(document.querySelectorAll('[role=status], [role=alert], [aria-live]')).toHaveLength(2);
  });

  it('the pairing state is announced with the attempts left; a wrong code marks the field and keeps the focus there',
    async () => {
      await openPopup('en', { kind: 'pairing', expires: 'x', attemptsLeft: 3 }, () => ({
        outcome: { kind: 'failed', code: 'WRONG_CODE', attemptsLeft: 2 },
        view: { kind: 'pairing', expires: 'x', attemptsLeft: 2 } }));
      expect(screen.getByRole('status').textContent).toBe('Enter the code that Hatchlock shows. 3 attempts left.');
      const input = screen.getByLabelText('Code');
      expect(document.activeElement).toBe(input);
      fireEvent.input(input, { target: { value: '111111' } });
      screen.getByRole('button', { name: 'Connect' }).focus();
      fireEvent.submit(input.closest('form')!);
      await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Wrong code. 2 attempts left.'));
      const again = screen.getByLabelText('Code');
      expect(again.getAttribute('aria-invalid')).toBe('true');
      expect(document.getElementById(again.getAttribute('aria-describedby')!)!.textContent)
        .toBe('Wrong code. 2 attempts left.');
      expect(document.activeElement).toBe(again);
    });

  it('Fill names its login; the confirmation takes the focus and Cancel gives it back', async () => {
    const time = clock();
    await openPopup('en', readyView([candidate({ match: 'site', matchedHost: 'login.example.com' })]), () => ({}),
      time);
    const fill = screen.getByRole('button', { name: 'Fill' });
    const described = (b: HTMLElement): string => (b.getAttribute('aria-describedby') ?? '').split(' ')
      .map((id) => document.getElementById(id)!.textContent).join(' | ');
    expect(described(fill)).toBe(`Example | ann | ${t('guard_wait')}`);
    // unavailable, but focusable: the focus stays on it
    fill.focus();
    expect(fill.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(fill);
    expect(document.querySelector('.confirm')).toBeNull();
    time.advance(600);
    expect(fill.getAttribute('aria-disabled')).toBe('false');
    expect(described(fill)).toBe('Example | ann');
    fireEvent.click(fill);
    const confirmFill = screen.getByRole('button', { name: 'Fill' });
    expect(document.activeElement).toBe(confirmFill);
    expect(described(confirmFill)).toContain('Fill the login of login.example.com into example.com?');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Fill' }));
  });

  it('Open in Hatchlock names its login and the badges it is about', async () => {
    await openPopup('en', readyView([candidate({ health: ['weak', 'breached'] })]));
    const link = screen.getByRole('button', { name: 'Open in Hatchlock' });
    const described = (link.getAttribute('aria-describedby') ?? '').split(' ')
      .map((id) => document.getElementById(id)!.textContent).join(' | ');
    expect(described).toBe('Example | ann | Weak passwordFound in a leak');
    expect(screen.getByRole('list', { name: 'Password health' }).querySelectorAll('li')).toHaveLength(2);
  });

  it('the disconnect confirmation takes the focus, Cancel gives it back', async () => {
    await openPopup('en', readyView([candidate()]));
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect this browser' }));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Disconnect' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Disconnect this browser' }));
  });

  it('a focused button that a render removes leaves the focus on the heading, not on the document', async () => {
    await openPopup('en', { kind: 'not-running' }, () => ({ view: { kind: 'locked' } }));
    const start = screen.getByRole('button', { name: 'Start Hatchlock' });
    start.focus();
    fireEvent.click(start);
    await screen.findByText('Hatchlock is locked.');
    expect(document.activeElement).toBe(screen.getByRole('heading', { level: 1 }));
  });
});

describe('options page: announcements and focus', () => {
  it('keeps the focus on a switch after saving and announces the result', async () => {
    await openOptions('en');
    const box = screen.getByLabelText('Fill logins');
    box.focus();
    fireEvent.click(box);
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Saved.'));
    expect(document.activeElement).toBe(screen.getByLabelText('Fill logins'));
    expect(screen.getAllByRole('status')).toHaveLength(1);
  });

  it('announces a refused permission; the disconnect confirmation takes the focus and the result is announced',
    async () => {
      await openOptions('en');
      fireEvent.click(screen.getByLabelText('Menu inside the page'));
      await waitFor(() => expect(screen.getByRole('status').textContent).toBe(t('inline_denied')));
      fireEvent.click(screen.getByRole('button', { name: 'Disconnect this browser' }));
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Disconnect' }));
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Disconnect this browser' }));
      fireEvent.click(screen.getByRole('button', { name: 'Disconnect this browser' }));
      fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
      await waitFor(() => expect(screen.getByRole('status').textContent).toBe(
        'This browser is disconnected from Hatchlock.'));
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Disconnect this browser' }));
    });

  it('stores nothing but the settings while doing so', async () => {
    const area = settingsArea();
    await openOptions('en', { area });
    fireEvent.click(screen.getByLabelText('Cards'));
    await waitFor(async () => expect((await area.get(SETTINGS_KEY))[SETTINGS_KEY]).toEqual({ ...DEFAULT_SETTINGS,
      cards: false }));
  });
});
