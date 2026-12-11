/**
 * The toolbar popup (concept 3.3, 3.4, 4.1, 6.3, 7.2): status, pairing, the candidates of the current page, and the
 * clicks that fill. It is a surface of the browser, not of the page. It never sees a password or a code and never
 * asks for the master passphrase; every text from the vault is shown as text (textContent), never as markup.
 */

import { displayHost } from '../shared/idn';
import type { CandidateView, LookalikeView, Outcome, Request, Response, VaultView, View } from '../shared/messages';

export type Send = (request: Request) => Promise<Response>;

/** Codes after which the popup asks for a fresh view: the session or the pairing state changed. */
const RELOAD = new Set(['SESSION_ENDED', 'NO_SESSION', 'LOCKED', 'OTHER_VAULT', 'UNPAIRED', 'CLOSED', 'DETACHED',
  'TIMEOUT', 'NO_ACCESS', 'PAIRING_FAILED', 'NO_PENDING_PAIRING', 'RUNNING']);

/** Codes whose message offers *Open Hatchlock*. */
const OPEN_APP = new Set(['CONFIRM_IN_APP', 'REPROMPT']);

/** Codes whose message offers *Open settings*: a switch of the options page refused the click. */
const OPEN_SETTINGS = new Set(['FILL_LOGINS_OFF', 'FILL_CODES_OFF']);

type NoticeAction = 'open-app' | 'settings' | null;

interface Notice {
  readonly text: string;
  readonly action: NoticeAction;
}

/** The lookalikes of the vaults, each host once (strong if any vault says so), strong ones first. */
export function lookalikesOf(vaults: readonly VaultView[]): LookalikeView[] {
  const byHost = new Map<string, LookalikeView>();
  for (const vault of vaults) {
    const l = vault.lookalike;
    if (l !== null && byHost.get(l.host)?.kind !== 'strong') {
      byHost.set(l.host, l);
    }
  }
  return [...byHost.values()].sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'strong' ? -1 : 1));
}

export function messageOf(code: string, attemptsLeft?: number): string {
  switch (code) {
    case 'CONFIRM_IN_APP':
      return 'Confirm this in the Hatchlock app, then click again.';
    case 'REPROMPT':
      return 'This login is protected: confirm it with your master passphrase in the Hatchlock app, then click again.';
    case 'RATE_LIMITED':
      return 'Too many requests at once. Wait a moment and try again.';
    case 'FORM_HIDDEN':
      return 'The login form is hidden or covered on this page.';
    case 'NO_FORM':
      return 'No login form found. Click into the username field first, then open Hatchlock again.';
    case 'NO_CODE_FIELD':
      return 'No one-time-code field found. Click into the code field first, then open Hatchlock again.';
    case 'PAGE_CHANGED':
    case 'NOT_TOP':
      return 'The page changed. Open Hatchlock again.';
    case 'NOT_FOUND':
      return 'This login changed in Hatchlock. Open Hatchlock again.';
    case 'NO_PASSWORD':
      return 'This login has no password.';
    case 'NO_TOTP':
      return 'This login has no one-time code.';
    case 'WRONG_CODE':
      return attemptsLeft === undefined ? 'Wrong code.'
        : `Wrong code. ${attemptsLeft} ${attemptsLeft === 1 ? 'attempt' : 'attempts'} left.`;
    case 'PAIRING_FAILED':
      return 'Connecting failed after three wrong codes. Start again.';
    case 'NO_PENDING_PAIRING':
      return 'The code has expired. Start again.';
    case 'PAIRING_BUSY':
      return 'Another browser is connecting right now. Try again in two minutes.';
    case 'NOT_INSTALLED':
      return 'This Hatchlock is not an installed package. Start it yourself.';
    case 'START_FAILED':
      return 'Hatchlock could not be started from the browser. Start it yourself (on Windows from the Start menu).';
    case 'MEMORY_LOW':
      return 'Hatchlock is low on memory. Restart Hatchlock.';
    case 'FILL_LOGINS_OFF':
      return 'Filling logins is turned off in the settings of this extension.';
    case 'FILL_CODES_OFF':
      return 'Filling one-time codes is turned off in the settings of this extension.';
    default:
      return `Hatchlock could not do this (${code}).`;
  }
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text !== undefined) {
    node.textContent = text;
  }
  if (className !== undefined) {
    node.className = className;
  }
  return node;
}

function button(label: string, onClick: () => void, className = 'secondary'): HTMLButtonElement {
  const b = el('button', label, className);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

/**
 * When the actions that act on the page or the connection (Fill, Fill code, Copy code, Disconnect) may be used: only
 * after the popup has shown its content, with its window focused, for `delayMs` (click timing: a page that opens
 * Hatchlock just before the user clicks must not have that click land on Fill). The time restarts on every render
 * and when the window gets the focus back; without the focus the buttons are disabled.
 */
export interface ActionGuard {
  readonly delayMs: number;
  now(): number;
  focused(): boolean;
  /** Calls `fn` after `ms` milliseconds. */
  later(fn: () => void, ms: number): void;
  /** Reports the popup window gaining (true) and losing (false) the focus. */
  watchFocus(fn: (focused: boolean) => void): void;
  /** Reports every pointerdown and keydown in the popup (capture phase). */
  watchInput(fn: () => void): void;
}

/** The popup's delay before Fill and the other page actions take clicks. */
export const ACTION_DELAY_MS = 600;

export interface PopupOptions {
  readonly root: HTMLElement;
  readonly send: Send;
  readonly tabId: number;
  /** Closes the popup (after a fill). */
  readonly close: () => void;
  /** Opens the options page. */
  readonly openSettings: () => void;
  readonly guard: ActionGuard;
}

export class Popup {
  private view: View | null = null;
  private notice: Notice | null = null;
  private confirming: CandidateView | null = null;
  private confirmingDisconnect = false;
  private busy = false;
  /** Since when the content has been shown with the window focused; null without the focus. */
  private armedAt: number | null = null;
  private guarded: HTMLButtonElement[] = [];

  constructor(private readonly options: PopupOptions) {
  }

  async start(): Promise<void> {
    this.options.guard.watchFocus((focused) => {
      this.arm(focused);
    });
    // input while the actions are still disabled restarts the time: clicking on and on never gets through
    this.options.guard.watchInput(() => {
      if (!this.armed()) {
        this.arm(true);
      }
    });
    this.render();
    await this.reload();
  }

  async reload(): Promise<void> {
    const response = await this.call({ type: 'view', tabId: this.options.tabId });
    if (response?.view !== undefined) {
      this.view = response.view;
    }
    this.render();
  }

  private async call(request: Request): Promise<Response | null> {
    this.busy = true;
    try {
      return await this.options.send(request);
    } catch {
      this.notice = { text: 'The extension could not reach its background. Close the popup and open it again.',
        action: null };
      return null;
    } finally {
      this.busy = false;
    }
  }

  /** Runs a request and shows what it did; reloads the view where the state changed. */
  private async run(request: Request): Promise<void> {
    if (this.busy) {
      return;
    }
    this.notice = null;
    this.render();
    const response = await this.call(request);
    if (response === null) {
      this.render();
      return;
    }
    if (response.view !== undefined) {
      this.view = response.view;
    }
    const outcome = response.outcome;
    if (outcome !== undefined) {
      if (outcome.kind === 'done' && outcome.what === 'filled') {
        this.options.close();
        return;
      }
      this.notice = this.noticeOf(outcome);
      if (outcome.kind === 'failed' && RELOAD.has(outcome.code) && response.view === undefined) {
        const keep = this.notice;
        await this.reload();
        this.notice = keep;
      }
    }
    this.render();
  }

  private noticeOf(outcome: Outcome): Notice | null {
    switch (outcome.kind) {
      case 'disconnected-locally':
        return { text: 'This browser forgot its connection. Hatchlock could not be told: remove the pairing there '
          + '(Settings, Browser extension).', action: null };
      case 'done':
        switch (outcome.what) {
          case 'copied':
            return { text: 'Hatchlock copied the code. It clears the clipboard after 20 seconds.', action: null };
          case 'started':
            return { text: 'Starting Hatchlock. Unlock it in its tab, then open this popup again.', action: null };
          case 'opened':
            return { text: 'Hatchlock opened its window in your browser.', action: null };
          case 'disconnected':
            return { text: 'This browser is disconnected from Hatchlock.', action: null };
          case 'forgotten':
            return { text: 'This browser forgot its connection to Hatchlock.', action: null };
          default:
            return null;
        }
      case 'failed':
        if (outcome.code === 'RUNNING') {
          return null;
        }
        return { text: messageOf(outcome.code, outcome.attemptsLeft),
          action: OPEN_APP.has(outcome.code) ? 'open-app' : OPEN_SETTINGS.has(outcome.code) ? 'settings' : null };
    }
  }

  // ------------------------------------------------------------------ the action guard

  private armed(): boolean {
    const guard = this.options.guard;
    return this.armedAt !== null && guard.focused() && guard.now() - this.armedAt >= guard.delayMs;
  }

  /** Restarts the time (focused) or stops it (not focused), and enables the buttons once it has passed. */
  private arm(focused: boolean): void {
    const guard = this.options.guard;
    this.armedAt = focused && guard.focused() ? guard.now() : null;
    this.updateGuarded();
    if (this.armedAt !== null && guard.delayMs > 0) {
      const since = this.armedAt;
      guard.later(() => {
        if (this.armedAt === since) {
          this.updateGuarded();
        }
      }, guard.delayMs);
    }
  }

  private updateGuarded(): void {
    const armed = this.armed();
    for (const b of this.guarded) {
      b.disabled = !armed;
    }
  }

  /** A button of an action on the page or the connection: disabled, and ignored, until the guard allows it. */
  private guardedButton(label: string, onClick: () => void, className?: string): HTMLButtonElement {
    const b = button(label, () => {
      if (this.armed()) {
        onClick();
      }
    }, className);
    this.guarded.push(b);
    return b;
  }

  // ------------------------------------------------------------------ rendering

  render(): void {
    this.guarded = [];
    this.renderContent();
    this.arm(true);
  }

  private renderContent(): void {
    const root = this.options.root;
    root.replaceChildren();
    const header = el('header');
    header.append(el('h1', 'Hatchlock'), button('Settings', () => this.options.openSettings(), 'link'));
    root.append(header);
    const view = this.view;
    if (view === null) {
      root.append(el('p', 'Connecting to Hatchlock…', 'muted'));
      return;
    }
    if (this.notice !== null) {
      const box = el('div', undefined, 'notice');
      box.setAttribute('role', 'status');
      box.append(el('p', this.notice.text));
      if (this.notice.action === 'open-app') {
        box.append(button('Open Hatchlock', () => void this.run({ type: 'open-app' })));
      } else if (this.notice.action === 'settings') {
        box.append(button('Open settings', () => this.options.openSettings()));
      }
      root.append(box);
    }
    switch (view.kind) {
      case 'no-host':
        this.message(root, 'Hatchlock\'s browser connection is not set up.',
          'In Hatchlock, open Settings, Browser extension, Set up browsers (or run "hatch browser setup"), then '
          + 'open this popup again.');
        break;
      case 'host-failed':
        this.message(root, 'The connection to Hatchlock stopped.',
          'Hatchlock must be installed where only you can change it. Run Set up browsers in Hatchlock again.');
        break;
      case 'not-running':
        this.message(root, 'Hatchlock is not running.');
        root.append(button('Start Hatchlock', () => void this.run({ type: 'start' }), 'primary'));
        break;
      case 'locked':
        this.message(root, 'Hatchlock is locked.',
          'Unlock it in the Hatchlock tab. This extension never asks for your master passphrase.');
        root.append(button('Open Hatchlock', () => void this.run({ type: 'open-app' }), 'primary'));
        break;
      case 'unpaired':
        this.message(root, 'Connect this browser to Hatchlock.',
          'Hatchlock will show a 6-digit code. You type it here; the connection is for all vaults on this computer.');
        root.append(button('Connect to Hatchlock', () => void this.run({ type: 'pair-begin' }), 'primary'));
        break;
      case 'pairing':
        this.pairing(root, view.attemptsLeft);
        break;
      case 'revoked':
        this.message(root, 'This browser is no longer connected to Hatchlock.');
        root.append(button('Connect again', () => void this.run({ type: 'pair-begin' }), 'primary'),
          button('Forget', () => void this.run({ type: 'forget' })));
        break;
      case 'rogue':
        this.message(root, 'This is not your Hatchlock.',
          'The program that answered does not hold this browser\'s connection. Nothing was sent to it.');
        this.footer(root);
        break;
      case 'no-access':
        this.message(root, 'The open vault has "No browser access" turned on.',
          'Hatchlock answers no browser requests for it. Change it in the vault\'s settings in Hatchlock.');
        this.footer(root);
        break;
      case 'error':
        this.message(root, messageOf(view.code));
        root.append(button('Try again', () => void this.reload()));
        break;
      case 'ready':
        this.ready(root, view);
        this.footer(root);
        break;
    }
  }

  private message(root: HTMLElement, title: string, detail?: string): void {
    root.append(el('p', title, 'title'));
    if (detail !== undefined) {
      root.append(el('p', detail, 'muted'));
    }
  }

  private pairing(root: HTMLElement, attemptsLeft: number): void {
    this.message(root, 'Enter the code that Hatchlock shows.',
      `Check that Hatchlock names this browser. ${attemptsLeft} ${attemptsLeft === 1 ? 'attempt' : 'attempts'} left.`);
    const form = el('form');
    const label = el('label', 'Code');
    const input = el('input');
    input.name = 'code';
    input.inputMode = 'numeric';
    input.autocomplete = 'off';
    input.maxLength = 6;
    input.pattern = '[0-9]{6}';
    input.required = true;
    input.spellcheck = false;
    label.append(input);
    const submit = el('button', 'Connect', 'primary');
    submit.type = 'submit';
    form.append(label, submit, button('Cancel', () => void this.run({ type: 'pair-cancel' })));
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const code = input.value.trim();
      if (/^\d{6}$/.test(code)) {
        void this.run({ type: 'pair-confirm', code });
      }
    });
    root.append(form);
    input.focus();
  }

  private ready(root: HTMLElement, view: Extract<View, { kind: 'ready' }>): void {
    const page = view.page;
    if (view.pageProblem !== null || page === null) {
      this.message(root, view.pageProblem === 'origin-mismatch'
        ? 'This page is sandboxed or has just changed. Nothing can be filled here.'
        : 'Hatchlock fills only on http and https pages.');
      return;
    }
    root.append(el('p', displayHost(page.host) + (page.port === (page.scheme === 'https' ? 443 : 80) ? ''
      : `:${page.port}`), 'host'));
    if (page.scheme === 'http') {
      root.append(el('p', 'This page is not encrypted (http). Only logins saved for http are offered.', 'warning'));
    }
    const any = view.vaults.some((v) => v.candidates.length > 0);
    const lookalikes = any ? [] : lookalikesOf(view.vaults);
    for (const lookalike of lookalikes) {
      this.lookalike(root, lookalike, page.host);
    }
    if (view.lookupProblem !== null) {
      const box = el('div', undefined, 'notice');
      box.append(el('p', view.lookupProblem === 'CONFIRM_IN_APP'
        ? 'Hatchlock asks you to allow more lookups in the app.' : messageOf(view.lookupProblem)));
      if (view.lookupProblem === 'CONFIRM_IN_APP') {
        box.append(button('Open Hatchlock', () => void this.run({ type: 'open-app' })));
      }
      root.append(box);
    }
    if (view.locked > 0) {
      root.append(el('p', `${view.locked} ${view.locked === 1 ? 'vault is' : 'vaults are'} locked.`, 'muted'));
    }
    if (view.noAccess > 0) {
      root.append(el('p', `${view.noAccess} open ${view.noAccess === 1 ? 'vault has' : 'vaults have'} no browser `
        + 'access.', 'muted'));
    }
    if (!any && lookalikes.length === 0 && view.lookupProblem === null) {
      root.append(el('p', `No logins for ${displayHost(page.host)}.`, 'muted'));
    }
    for (const vault of view.vaults) {
      if (vault.candidates.length > 0) {
        this.vault(root, vault, page.host, view.vaults.length > 1);
      }
    }
  }

  /**
   * What the popup says on a page that resembles a saved site (concept 6.4), with both hosts and the punycode of
   * an A-label host, so the difference is visible. A strong resemblance is a warning (an alert); a weak one, which
   * may be a sister site, a calm notice. Nothing to fill and no button.
   */
  private lookalike(root: HTMLElement, lookalike: LookalikeView, pageHost: string): void {
    const site = displayHost(lookalike.host);
    if (lookalike.kind === 'weak') {
      root.append(el('p', `You saved a login for ${site}, not for this site.`, 'notice lookalike-weak'));
      return;
    }
    const box = el('div', undefined, 'lookalike');
    box.setAttribute('role', 'alert');
    box.append(el('p', `This is not ${site}.`, 'lookalike-title'));
    box.append(el('p', `You saved a login for ${site}; this page is ${displayHost(pageHost)}. `
      + 'Hatchlock fills nothing here. If you want that site, type its address yourself.'));
    root.append(box);
  }

  private vault(root: HTMLElement, vault: VaultView, pageHost: string, named: boolean): void {
    const section = el('section');
    section.setAttribute('aria-label', vault.vault);
    if (named) {
      section.append(el('h2', vault.vault));
    }
    const exact = vault.candidates.filter((c) => c.match === 'exact');
    const site = vault.candidates.filter((c) => c.match === 'site');
    if (exact.length > 0) {
      section.append(this.list(exact, pageHost));
    }
    if (site.length > 0) {
      section.append(el('h3', 'Other addresses of this site'), this.list(site, pageHost));
    }
    if (vault.truncated) {
      section.append(el('p', 'More logins match than fit here.', 'muted'));
    }
    root.append(section);
  }

  private list(candidates: readonly CandidateView[], pageHost: string): HTMLUListElement {
    const ul = el('ul');
    for (const candidate of candidates) {
      ul.append(this.item(candidate, pageHost));
    }
    return ul;
  }

  private item(c: CandidateView, pageHost: string): HTMLLIElement {
    const li = el('li');
    li.append(el('span', c.title === '' ? '(no title)' : c.title, 'entry-title'));
    if (c.username !== '') {
      li.append(el('span', c.username, 'entry-user'));
    }
    if (c.matchedHost !== pageHost) {
      li.append(el('span', `from ${displayHost(c.matchedHost)}`, 'entry-host'));
    }
    if (c.reprompt) {
      li.append(el('span', 'Protected', 'badge'));
    }
    if (this.confirming === c) {
      const box = el('div', undefined, 'confirm');
      box.append(el('p', `Fill the login of ${displayHost(c.matchedHost)} into ${displayHost(pageHost)}?`));
      box.append(
        this.guardedButton('Fill', () => {
          this.confirming = null;
          void this.run({ type: 'fill', instance: c.instance, ref: c.ref, confirmed: true });
        }, 'primary'),
        button('Cancel', () => {
          this.confirming = null;
          this.render();
        }));
      li.append(box);
      return li;
    }
    const actions = el('div', undefined, 'actions');
    actions.append(this.guardedButton('Fill', () => {
      if (c.match === 'site') {
        this.confirming = c; // a site match needs a second click on a confirmation naming both hosts
        this.render();
        return;
      }
      void this.run({ type: 'fill', instance: c.instance, ref: c.ref, confirmed: false });
    }, 'primary'));
    if (c.hasTotp) {
      actions.append(
        this.guardedButton('Fill code', () => void this.run({ type: 'fill-code', instance: c.instance, ref: c.ref })),
        this.guardedButton('Copy code', () => void this.run({ type: 'copy-code', instance: c.instance, ref: c.ref })));
    }
    li.append(actions);
    return li;
  }

  private footer(root: HTMLElement): void {
    const footer = el('footer');
    if (this.confirmingDisconnect) {
      footer.append(el('p', 'Disconnect this browser from Hatchlock? You will need a new code to connect again.'),
        this.guardedButton('Disconnect', () => {
          this.confirmingDisconnect = false;
          void this.run({ type: 'disconnect' });
        }, 'danger'),
        button('Cancel', () => {
          this.confirmingDisconnect = false;
          this.render();
        }));
    } else {
      footer.append(this.guardedButton('Disconnect this browser', () => {
        this.confirmingDisconnect = true;
        this.render();
      }, 'link'));
    }
    root.append(footer);
  }
}
