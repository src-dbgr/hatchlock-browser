/**
 * The toolbar popup (concept 3.3, 3.4, 4.1, 6.3, 7.2): status, pairing, the candidates of the current page, and the
 * clicks that fill or copy. It is a surface of the browser, not of the page. It never sees a password or a code (the
 * app copies them to the system clipboard itself) and never asks for the master passphrase; every text from the
 * vault is shown as text (textContent), never as markup.
 */

import { t, type MessageKey } from '../shared/i18n';
import { displayHost, unicodeHost } from '../shared/idn';
import { pageOf } from '../shared/origin';
import {
  GENERATE_DEFAULTS, GENERATE_LIMITS, MAX_USERNAME, type CandidateView, type CodeAfterFill, type CodeOffer,
  type CopyWhat, type GenerateOptions, type HealthFlag, type ItemView, needsSecondClick, PLAIN_HTTP_PARTS,
  SENSITIVE_PARTS,
  type LookalikeView,
  type Outcome, type PageInfo, type ProposalView, type Request, type Response, type VaultView, type View,
} from '../shared/messages';

export type Send = (request: Request) => Promise<Response>;

/** Codes after which the popup asks for a fresh view: the session or the pairing state changed. */
const RELOAD = new Set(['SESSION_ENDED', 'NO_SESSION', 'LOCKED', 'OTHER_VAULT', 'UNPAIRED', 'CLOSED', 'DETACHED',
  'TIMEOUT', 'NO_ACCESS', 'PAIRING_FAILED', 'NO_PENDING_PAIRING', 'RUNNING']);

/** Codes whose message offers *Open Hatchlock*. */
const OPEN_APP = new Set(['CONFIRM_IN_APP', 'REPROMPT', 'ITEM_REPROMPT', 'CARD_CONFIRM', 'NO_IDENTITIES', 'NO_WRITE',
  'PICK_BUSY']);

/** Codes whose message offers *Open settings*: a switch of the options page refused the click. */
const OPEN_SETTINGS = new Set(['FILL_LOGINS_OFF', 'FILL_CODES_OFF', 'CARDS_OFF', 'IDENTITIES_OFF']);

type NoticeAction = 'open-app' | 'settings' | null;

interface Notice {
  readonly text: string;
  readonly action: NoticeAction;
  /** An error: announced at once (role="alert"); other notices politely (role="status"). */
  readonly urgent: boolean;
}

/** The id of the hidden description of the action guard's buttons while they wait. */
const GUARD_HINT_ID = 'guard-hint';

/** What a confirmation of a `site` match is for: a fill, or the app's copy of the password or the code. */
type ConfirmAction = 'fill' | 'password' | 'totp';

/** The question, the confirming button's label and the focus key of the button that opened it. */
const CONFIRM: Readonly<Record<ConfirmAction, { question: MessageKey; label: MessageKey; opener: string }>> = {
  fill: { question: 'confirm_fill', label: 'action_fill', opener: 'fill' },
  password: { question: 'confirm_copyPassword', label: 'action_copyPassword', opener: 'copy-password' },
  totp: { question: 'confirm_copyCode', label: 'action_copyCode', opener: 'copy-code' },
};

/** The notice of each copy: the app clears the clipboard after 20 s. */
const COPIED_TEXT: Readonly<Record<CopyWhat, MessageKey>> = {
  username: 'notice_copiedUsername',
  password: 'notice_copiedPassword',
  totp: 'notice_copiedCode',
};

/** The badge of each flag of the app's password check: a text, never a color alone. */
const HEALTH_TEXT: Readonly<Record<HealthFlag, MessageKey>> = {
  weak: 'health_weak',
  reused: 'health_reused',
  old: 'health_old',
  breached: 'health_breached',
};

/** The text of each code whose message is fixed. */
const CODE_TEXT: Readonly<Record<string, MessageKey>> = {
  CONFIRM_IN_APP: 'err_confirmInApp',
  REPROMPT: 'err_reprompt',
  RATE_LIMITED: 'err_rateLimited',
  BUSY: 'err_rateLimited',
  FORM_HIDDEN: 'err_formHidden',
  NO_FORM: 'err_noForm',
  NO_CODE_FIELD: 'err_noCodeField',
  PAGE_CHANGED: 'err_pageChanged',
  NOT_TOP: 'err_pageChanged',
  FRAME_REFUSED: 'err_frameRefused',
  TAB_NOT_OPENED: 'err_tabNotOpened',
  NOT_FOUND: 'err_notFound',
  NO_PASSWORD: 'err_noPassword',
  NO_TOTP: 'err_noTotp',
  PAIRING_FAILED: 'err_pairingFailed',
  NO_PENDING_PAIRING: 'err_noPendingPairing',
  PAIRING_BUSY: 'err_pairingBusy',
  NOT_INSTALLED: 'err_notInstalled',
  START_FAILED: 'err_startFailed',
  MEMORY_LOW: 'err_memoryLow',
  PROTO_MISMATCH: 'err_protoMismatch',
  FILL_LOGINS_OFF: 'err_fillLoginsOff',
  FILL_CODES_OFF: 'err_fillCodesOff',
  NO_WRITE: 'err_noWrite',
  READ_ONLY: 'err_readOnly',
  NOT_SECURE: 'err_notSecure',
  LOOKALIKE: 'err_lookalikeNoSite',
  AMBIGUOUS: 'err_ambiguous',
  GENERATED_ENTRY: 'err_generatedEntry',
  INVALID_VALUE: 'err_invalidValue',
  NO_NEW_PASSWORD_FIELD: 'err_noNewPasswordField',
  PASSWORD_MISMATCH: 'err_passwordMismatch',
  EMPTY_PASSWORD: 'err_emptyPassword',
  GENERATED_NOT_FILLED: 'err_generatedNotFilled',
  PICK_BUSY: 'err_pickBusy',
  PICK_LOOKALIKE: 'err_pickLookalike',
  CARDS_OFF: 'err_cardsOff',
  IDENTITIES_OFF: 'err_identitiesOff',
  NO_VALUE: 'err_noValue',
  NO_FORM_FIELDS: 'err_noFormFields',
  FORM_CHOOSE: 'err_formChoose',
  CARD_NOT_SECURE: 'err_cardNotSecure',
  CARD_CONFIRM: 'err_cardConfirm',
  NO_IDENTITIES: 'err_noIdentities',
  CONFIRM_PARTS: 'err_confirmParts',
  ITEM_LOOKALIKE: 'err_itemLookalike',
  ITEM_REPROMPT: 'err_itemReprompt',
};

/** The words of the parts a payment or address form receives, each once, in this order. */
const PART_TEXT: Readonly<Record<string, MessageKey>> = {
  'cc-name': 'part_holder', 'cc-given-name': 'part_holder', 'cc-family-name': 'part_holder',
  'cc-number': 'part_number', 'cc-exp': 'part_expiry', 'cc-exp-month': 'part_expiry', 'cc-exp-year': 'part_expiry',
  'cc-csc': 'part_csc', 'cc-type': 'part_brand',
  name: 'part_name', 'given-name': 'part_name', 'family-name': 'part_name', email: 'part_email', tel: 'part_tel',
  organization: 'part_organization', 'street-address': 'part_address', 'address-line1': 'part_address',
  'address-line2': 'part_address', 'address-line3': 'part_address', 'address-level1': 'part_address',
  'address-level2': 'part_address', 'postal-code': 'part_address', 'country-name': 'part_address',
  bday: 'part_birthDate', 'bday-day': 'part_birthDate', 'bday-month': 'part_birthDate', 'bday-year': 'part_birthDate',
};

/**
 * Where a frame of another site would take the user: its host, and the whole origin (scheme and port) when the
 * scheme is http or the port is not the default; a punycode host also in its Unicode form, the ASCII form in
 * parentheses.
 */
export function frameSiteText(origin: string): string {
  const site = pageOf(origin);
  if (site === null) {
    return origin;
  }
  const plain = site.scheme === 'https' && site.port === 443;
  const port = site.port === (site.scheme === 'https' ? 443 : 80) ? '' : `:${site.port}`;
  const ascii = plain ? site.host : `${site.scheme}://${site.host}${port}`;
  const unicode = unicodeHost(site.host);
  return unicode === site.host ? ascii
    : `${plain ? unicode : `${site.scheme}://${unicode}${port}`} (${ascii})`;
}

/** Puts a text with one host into `node`, the host in its own `.host` element (monospace), the rest as text. */
function withHost<T extends HTMLElement>(node: T, text: (host: string) => string, host: string): T {
  const MARK = '\uE000';
  const [before, after] = text(MARK).split(MARK);
  node.replaceChildren();
  if (after === undefined) {
    node.textContent = text(host);
    return node;
  }
  node.append(before ?? '', el('span', host, 'host'), after);
  return node;
}

/** A page's host as the popup shows it, with its port if that is not the scheme's default. */
function hostWithPort(page: PageInfo): string {
  return displayHost(page.host) + (page.port === (page.scheme === 'https' ? 443 : 80) ? '' : `:${page.port}`);
}

/** "Name, E-mail, Birth date": the parts in words, each word once. */
export function partsText(parts: readonly string[]): string {
  const keys = [...new Set(parts.map((p) => PART_TEXT[p]).filter((k): k is MessageKey => k !== undefined))];
  return keys.map((k) => t(k)).join(', ');
}

/** "1 attempt left." or "N attempts left." */
export function attemptsLeft(count: number): string {
  return count === 1 ? t('attemptsLeftOne') : t('attemptsLeftOther', { count });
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

export function messageOf(code: string, attemptsLeftCount?: number, site?: string): string {
  if (code === 'LOOKALIKE' && site !== undefined) {
    return t('err_lookalike', { site: displayHost(site) });
  }
  if (code === 'WRONG_CODE') {
    return attemptsLeftCount === undefined ? t('err_wrongCode') : `${t('err_wrongCode')} ${attemptsLeft(attemptsLeftCount)}`;
  }
  const key = Object.hasOwn(CODE_TEXT, code) ? CODE_TEXT[code] : undefined;
  return key === undefined ? t('err_unknown', { code }) : t(key);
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

/**
 * A button. `focusKey` names it across re-renders (default: its label), so that the focus stays on it when the
 * popup renders again; within a list item the item's key is added (focusKeyOf).
 */
function button(label: string, onClick: () => void, className = 'secondary', focusKey = label): HTMLButtonElement {
  const b = el('button', label, className);
  b.type = 'button';
  b.dataset.focus = focusKey;
  b.addEventListener('click', onClick);
  return b;
}

/**
 * When the actions that act on the page, the clipboard or the connection (Fill, Fill code, Copy username, Copy
 * password, Copy code, Disconnect) may be used: only
 * after the popup has shown its content, with its window focused, for `delayMs` (click timing: a page that opens
 * Hatchlock just before the user clicks must not have that click land on Fill). The time restarts on every render
 * and when the window gets the focus back; without the focus the buttons are unavailable (`aria-disabled`).
 */
export interface ActionGuard {
  readonly delayMs: number;
  now(): number;
  focused(): boolean;
  /** Calls `fn` after `ms` milliseconds (also the tick of the copied code's countdown). */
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
  /** Closes the popup (after a fill). Not called in the side panel, which stays open and says that it filled. */
  readonly close: () => void;
  /** Opens the options page. */
  readonly openSettings: () => void;
  readonly guard: ActionGuard;
  /**
   * The toolbar popup only, where the browser can open the side panel (sidebar): *Open in side panel*, which opens
   * it (the click is the user gesture the browser requires) and closes the popup.
   */
  readonly openPanel?: (() => void) | undefined;
  /**
   * The side panel (Chrome `side_panel`, Firefox `sidebar_action`): it stays open across tab switches and
   * navigations, so its page changes (`show`), and the browser may not let it read the page it now shows (no
   * `activeTab` grant for that tab): then it says how to grant it. It never closes itself.
   */
  readonly panel?: boolean | undefined;
}

/** The key of a focusable element across re-renders: its list item's key and its own (see `button`). */
function focusKeyOf(node: Element | null): string | null {
  if (!(node instanceof HTMLElement) || node.dataset.focus === undefined) {
    return null;
  }
  const item = node.closest<HTMLElement>('[data-key]');
  return `${item?.dataset.key ?? ''}|${node.dataset.focus}`;
}

export class Popup {
  private view: View | null = null;
  /** The tab this UI shows; the side panel changes it (`show`). */
  private tabId: number;
  /**
   * Counts the tabs (and pages) shown: an answer to a request sent for an earlier one is dropped, so the side panel
   * never shows a view of a tab other than the one it now shows (tab switches race with the answers).
   */
  private generation = 0;
  /**
   * The side panel: the origin of the page it shows that the user asked for or that the background let through (its
   * view was built, not `ask`), so asking again for it (a reload, *Check again*) does not ask the user again; the
   * background builds that view only while the tab still shows exactly this origin. Reset for every other tab or
   * page.
   */
  private passed: string | null = null;
  private notice: Notice | null = null;
  /** The notice was set by the last request and has not been announced yet. */
  private noticeFresh = false;
  /** A `site` match waiting for the second click on a confirmation naming both hosts: to fill, or to copy. */
  private confirming: { readonly candidate: CandidateView; readonly action: ConfirmAction } | null = null;
  private confirmingDisconnect = false;
  /** An identity whose fill waits for the second click naming its sensitive parts (or an http page). */
  private confirmingItem: ItemView | null = null;
  /** The app's proposal of a save or generate, waiting for *Confirm*. */
  private proposal: ProposalView | null = null;
  /** The generate form, open with its username suggestion. */
  private generating: { username: string } | null = null;
  /** The vault (instance) a save or generate goes to, when several are open. */
  private writeInstance: string | null = null;
  private busy = false;
  /** Since when the content has been shown with the window focused; null without the focus. */
  private armedAt: number | null = null;
  private guarded: HTMLButtonElement[] = [];
  /** The focus key to move to after the next render (a confirmation that opened or closed). */
  private pendingFocus: string | null = null;
  /** What the live regions said last: the state and a strong lookalike warning are announced when they change. */
  private announcedState = '';
  private announcedAlert = '';
  private readonly content: HTMLElement;
  /** Persistent live regions (a region added together with its text is not reliably announced). */
  private readonly status: HTMLElement;
  private readonly alert: HTMLElement;
  private entryIds = 0;
  /**
   * The copied code's countdown: until when (the guard's clock, ms) the code the app copied is valid. Shown under
   * the notice and updated in place every second, without a render (which would restart the action guard) and
   * without a live region: only its end is announced, once.
   */
  private codeValid: { readonly until: number; expired: boolean } | null = null;
  /** Ends the ticks of an earlier countdown. */
  private countdownRun = 0;

  constructor(private readonly options: PopupOptions) {
    this.tabId = options.tabId;
    this.content = el('div', undefined, 'content');
    this.status = el('div', undefined, 'sr-only');
    this.status.setAttribute('role', 'status');
    this.alert = el('div', undefined, 'sr-only');
    this.alert.setAttribute('role', 'alert');
    const hint = el('p', t('guard_wait'));
    hint.id = GUARD_HINT_ID;
    hint.hidden = true;
    options.root.replaceChildren(this.content, this.status, this.alert, hint);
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
    await this.requestView(null);
  }

  /** Asks for the view; `asked`: the origin of the page whose *Show logins for <host>* the user clicked. */
  private async requestView(asked: string | null): Promise<void> {
    if (asked !== null) {
      this.passed = asked;
    }
    const generation = this.generation;
    const response = await this.call(this.passed !== null && this.options.panel === true ? { type: 'view',
      tabId: this.tabId, show: this.passed } : { type: 'view', tabId: this.tabId });
    if (generation !== this.generation) {
      return; // a view of a tab (or page) the panel no longer shows
    }
    if (response?.view !== undefined) {
      this.view = response.view;
      // a page the background let through (read under a user action's grant, or the popup's hand-off)
      if (response.view.kind === 'ready' && response.view.page !== null) {
        this.passed = response.view.page.origin;
      } else if (response.view.kind === 'ask') {
        this.passed = null; // another page than the one approved: the user asks again
      }
    }
    this.render();
  }

  /**
   * The side panel: the active tab changed, or its page is changing. Everything shown for the earlier page goes at
   * once (its logins, a confirmation, a proposal, a notice), so nothing of it can be clicked; with `tabId` the view
   * of that tab is then asked for, without it the panel waits (a page that is loading). An answer still on its way
   * for the earlier page is dropped. The background binds every click to the tab and origin of the last view it
   * gave this panel and checks both again at the click.
   */
  async show(tabId: number | null): Promise<void> {
    this.generation++;
    this.view = null;
    this.passed = null;
    this.setNotice(null);
    this.confirming = null;
    this.confirmingDisconnect = false;
    this.confirmingItem = null;
    this.proposal = null;
    this.generating = null;
    this.writeInstance = null;
    this.stopCountdown();
    this.render();
    if (tabId !== null) {
      this.tabId = tabId;
      await this.reload();
    }
  }

  /** The side panel got the focus again: if it could not read the page, try again (the user may have granted it). */
  async refocused(): Promise<void> {
    if (this.view?.kind === 'ready' && this.view.pageProblem === 'no-grant' && !this.busy) {
      await this.reload();
    }
  }

  private async call(request: Request): Promise<Response | null> {
    this.busy = true;
    try {
      return await this.options.send(request);
    } catch {
      this.setNotice({ text: t('popup_noBackground'), action: null, urgent: true });
      return null;
    } finally {
      this.busy = false;
    }
  }

  private setNotice(notice: Notice | null): void {
    this.notice = notice;
    this.noticeFresh = notice !== null;
  }

  /** Runs a request and shows what it did; reloads the view where the state changed. */
  private async run(request: Request): Promise<void> {
    if (this.busy) {
      return;
    }
    this.setNotice(null);
    this.stopCountdown();
    this.render();
    const generation = this.generation;
    const response = await this.call(request);
    if (generation !== this.generation) {
      // the side panel moved on to another tab or page meanwhile: this answer is not about what it shows. Only that
      // something was done is said (a fill, a save, a copy), never anything of the earlier page.
      this.lateOutcome(response?.outcome);
      return;
    }
    if (response === null) {
      this.render();
      return;
    }
    if (response.view !== undefined) {
      this.view = response.view;
    }
    const outcome = response.outcome;
    if (outcome?.kind === 'proposal') {
      this.proposal = outcome.proposal;
      this.generating = null;
      this.pendingFocus = '|write-confirm';
    } else if (outcome?.kind === 'generate-form') {
      this.generating = { username: outcome.username };
      this.pendingFocus = '|generate-username';
    } else if (outcome !== undefined && (request.type === 'write-confirm' || request.type === 'write-cancel'
      || outcome.kind === 'failed' && (request.type === 'save' || request.type === 'generate'))) {
      this.proposal = null;
    }
    if (outcome?.kind === 'copied' && outcome.what === 'totp' && outcome.remaining !== undefined) {
      this.startCountdown(outcome.remaining);
    }
    if (outcome !== undefined) {
      if (outcome.kind === 'done' && outcome.what === 'filled') {
        if (outcome.code === undefined) {
          if (this.options.panel !== true) {
            this.options.close();
            return;
          }
          // the side panel stays open: it says so instead
          this.setNotice({ text: t('notice_filled'), action: null, urgent: false });
          this.render();
          return;
        }
        // the code after the fill: the popup stays open to say whether the app copied it, and for how long
        this.setNotice(this.codeAfterFillNotice(outcome.code));
        if (outcome.code.copied) {
          this.startCountdown(outcome.code.remaining);
        }
        this.render();
        return;
      }
      this.setNotice(this.noticeOf(outcome));
      if (outcome.kind === 'failed' && RELOAD.has(outcome.code) && response.view === undefined) {
        const keep = this.notice;
        await this.reload();
        this.setNotice(keep);
      }
    }
    this.render();
  }

  /** The side panel: an action on the page it showed before finished after it moved on. */
  private lateOutcome(outcome: Outcome | undefined): void {
    if (outcome === undefined || (outcome.kind !== 'done' && outcome.kind !== 'copied'
      && outcome.kind !== 'disconnected-locally')) {
      return; // a failure, a proposal or a form belongs to the earlier page: dropped
    }
    if (outcome.kind === 'done' && outcome.what === 'tab-opened') {
      return; // the new tab is the one shown now: nothing to say about the earlier page
    }
    this.setNotice({ text: t(outcome.kind === 'copied' ? 'notice_copiedPrevious' : 'notice_donePrevious'),
      action: null, urgent: false });
    if (this.view !== null) {
      this.render(); // otherwise it shows with the next view
    }
  }

  /** What the popup says after a fill with *Copy the one-time code after filling a login* on. */
  private codeAfterFillNotice(code: CodeAfterFill): Notice {
    if (code.copied) {
      return { text: t('notice_filledCodeCopied'), action: null, urgent: false };
    }
    return { text: t('notice_filledCodeNotCopied', { reason: messageOf(code.code) }),
      action: OPEN_APP.has(code.code) ? 'open-app' : OPEN_SETTINGS.has(code.code) ? 'settings' : null,
      urgent: true };
  }

  private noticeOf(outcome: Outcome): Notice | null {
    const info = (key: MessageKey): Notice => ({ text: t(key), action: null, urgent: false });
    switch (outcome.kind) {
      case 'disconnected-locally':
        return info('notice_disconnectedLocally');
      case 'copied':
        return info(COPIED_TEXT[outcome.what]);
      case 'done':
        switch (outcome.what) {
          case 'started':
            return info('notice_started');
          case 'opened':
            return info('notice_opened');
          case 'disconnected':
            return info('notice_disconnected');
          case 'forgotten':
            return info('notice_forgotten');
          case 'created':
            return info('notice_created');
          case 'updated':
            return info('notice_updated');
          case 'picking':
            return info('notice_picking');
          case 'health-shown':
            return info('notice_healthShown');
          case 'tab-opened':
            return info('notice_frameTabOpened');
          default:
            return null;
        }
      case 'proposal':
      case 'generate-form':
        return null;
      case 'failed':
        if (outcome.code === 'RUNNING') {
          return null;
        }
        return { text: messageOf(outcome.code, outcome.attemptsLeft, outcome.site),
          action: OPEN_APP.has(outcome.code) ? 'open-app' : OPEN_SETTINGS.has(outcome.code) ? 'settings' : null,
          urgent: true };
    }
  }

  // ------------------------------------------------------------------ the copied code's countdown

  private startCountdown(remaining: number): void {
    const run = ++this.countdownRun;
    this.codeValid = { until: this.options.guard.now() + remaining * 1000, expired: false };
    this.options.guard.later(() => this.tick(run), 1000);
  }

  private stopCountdown(): void {
    this.countdownRun++;
    this.codeValid = null;
  }

  /** Whole seconds the copied code is still valid (0 once it has expired). */
  private secondsLeft(): number {
    const valid = this.codeValid;
    return valid === null ? 0 : Math.max(0, Math.ceil((valid.until - this.options.guard.now()) / 1000));
  }

  private countdownText(): string {
    const seconds = this.secondsLeft();
    return seconds > 0 ? t('code_validFor', { seconds }) : t('code_expired');
  }

  /** Once a second: the number in place; at the end, the expiry text, announced politely once. */
  private tick(run: number): void {
    const valid = this.codeValid;
    if (run !== this.countdownRun || valid === null || valid.expired) {
      return;
    }
    const text = this.countdownText();
    const shown = this.content.querySelector('[data-countdown]');
    if (shown !== null) {
      shown.textContent = text;
    }
    if (this.secondsLeft() === 0) {
      valid.expired = true;
      this.status.textContent = text; // the only announcement after the copy itself: a change of state
      return;
    }
    this.options.guard.later(() => this.tick(run), 1000);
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

  /**
   * The guarded buttons are `aria-disabled` while they wait, not `disabled`: they keep the focus (a keyboard user
   * does not lose their place when the popup renders again) and a screen reader announces them as unavailable, with
   * the reason as their description. Their click handlers ignore every click until the guard allows it.
   */
  private updateGuarded(): void {
    const armed = this.armed();
    for (const b of this.guarded) {
      b.setAttribute('aria-disabled', String(!armed));
      const described = [b.dataset.describedBy ?? '', armed ? '' : GUARD_HINT_ID].filter((id) => id !== '').join(' ');
      if (described === '') {
        b.removeAttribute('aria-describedby');
      } else {
        b.setAttribute('aria-describedby', described);
      }
    }
  }

  /** A button of an action on the page or the connection: unavailable, and ignored, until the guard allows it. */
  private guardedButton(label: string, onClick: () => void, className?: string, focusKey?: string,
    describedBy?: string): HTMLButtonElement {
    const b = button(label, () => {
      if (this.armed()) {
        onClick();
      }
    }, className, focusKey);
    if (describedBy !== undefined) {
      b.dataset.describedBy = describedBy;
    }
    this.guarded.push(b);
    return b;
  }

  // ------------------------------------------------------------------ rendering

  render(): void {
    const active = this.content.ownerDocument.activeElement;
    const hadFocus = active !== null && this.content.contains(active);
    const previous = hadFocus ? focusKeyOf(active) : null;
    this.guarded = [];
    this.entryIds = 0;
    this.renderContent();
    this.restoreFocus(previous, hadFocus);
    this.announce();
    this.arm(true);
  }

  /**
   * Keeps the keyboard focus where it was across a render (the same button, found by its focus key), or moves it
   * where a confirmation asks for it; if the focused element is gone, the focus goes to the heading rather than
   * being lost.
   */
  private restoreFocus(previous: string | null, hadFocus: boolean): void {
    const wanted = this.pendingFocus ?? previous;
    this.pendingFocus = null;
    if (wanted !== null) {
      for (const node of this.content.querySelectorAll<HTMLElement>('[data-focus]')) {
        if (focusKeyOf(node) === wanted) {
          node.focus();
          return;
        }
      }
    }
    const active = this.content.ownerDocument.activeElement;
    if (hadFocus && (active === null || !this.content.contains(active))) {
      this.content.querySelector<HTMLElement>('h1')?.focus();
    }
  }

  /** Tells screen readers what changed: a fresh notice, a new state, a strong lookalike warning. */
  private announce(): void {
    const polite: string[] = [];
    const urgent: string[] = [];
    if (this.noticeFresh && this.notice !== null) {
      (this.notice.urgent ? urgent : polite).push(this.notice.text);
      if (this.codeValid !== null) {
        polite.push(this.countdownText()); // with the copy's notice, once; never every second
      }
    }
    this.noticeFresh = false;
    const state = this.stateText();
    if (state !== '' && state !== this.announcedState) {
      polite.push(state);
    }
    this.announcedState = state;
    const warning = this.warningText();
    if (warning !== '' && warning !== this.announcedAlert) {
      urgent.push(warning);
    }
    this.announcedAlert = warning;
    if (polite.length > 0) {
      this.status.textContent = polite.join(' ');
    }
    if (urgent.length > 0) {
      this.alert.textContent = urgent.join(' ');
    }
  }

  /** One sentence for the current state (what a sighted user sees first), '' while connecting. */
  private stateText(): string {
    const view = this.view;
    if (view === null) {
      return '';
    }
    switch (view.kind) {
      case 'no-host':
        return t('view_noHost');
      case 'host-failed':
        return t('view_hostFailed');
      case 'not-running':
        return t('view_notRunning');
      case 'locked':
        return t('view_locked');
      case 'unpaired':
        return t('view_unpaired');
      case 'pairing':
        return `${t('pairing_title')} ${attemptsLeft(view.attemptsLeft)}`;
      case 'revoked':
        return t('view_revoked');
      case 'rogue':
        return t('view_rogue');
      case 'no-access':
        return t('view_noAccess');
      case 'ask':
        return t('panel_ask', { host: displayHost(view.page.host) });
      case 'error':
        return messageOf(view.code);
      case 'ready': {
        const page = view.page;
        if (view.pageProblem !== null || page === null) {
          return this.pageProblemText(view.pageProblem);
        }
        const host = displayHost(page.host);
        const count = view.vaults.reduce((n, v) => n + v.candidates.length, 0);
        if (count === 0 && view.lookupProblem !== null) {
          return view.lookupProblem === 'CONFIRM_IN_APP' ? t('ready_lookupMoreInApp') : messageOf(view.lookupProblem);
        }
        if (count === 0) {
          // a strong lookalike is announced as an alert (warningText); a weak one, which may be a sister site, here
          const lookalikes = lookalikesOf(view.vaults);
          return lookalikes.length === 0 ? t('ready_noLogins', { host }) : lookalikes.filter((l) => l.kind === 'weak')
            .map((l) => t('lookalike_weak', { site: displayHost(l.host) })).join(' ');
        }
        return count === 1 ? t('ready_loginsOne', { host }) : t('ready_loginsOther', { count, host });
      }
    }
  }

  /** The strong lookalike warnings of the current view, as one text; '' without one. */
  private warningText(): string {
    const view = this.view;
    if (view?.kind !== 'ready' || view.page === null || view.pageProblem !== null
      || view.vaults.some((v) => v.candidates.length > 0)) {
      return '';
    }
    const page = view.page;
    return lookalikesOf(view.vaults).filter((l) => l.kind === 'strong')
      .map((l) => this.lookalikeTexts(l, page.host).join(' ')).join(' ');
  }

  private pageProblemText(problem: string | null): string {
    if (problem === 'no-grant' && this.options.panel === true) {
      return t('panel_noGrant');
    }
    return problem === 'origin-mismatch' ? t('ready_originMismatch') : t('ready_onlyHttp');
  }

  private renderContent(): void {
    const root = this.content;
    root.replaceChildren();
    const header = el('header');
    const title = el('h1', t('extName'));
    title.tabIndex = -1;
    header.append(title);
    const openPanel = this.options.openPanel;
    if (openPanel !== undefined && this.options.panel !== true) {
      header.append(button(t('popup_openPanel'), () => openPanel(), 'link', 'open-panel'));
    }
    header.append(button(t('popup_settings'), () => this.options.openSettings(), 'link', 'settings'));
    root.append(header);
    const view = this.view;
    if (view === null) {
      root.append(el('p', t('popup_connecting'), 'muted'));
      return;
    }
    if (this.notice !== null) {
      const box = el('div', undefined, 'notice');
      box.append(el('p', this.notice.text));
      if (this.codeValid !== null) {
        // not a live region: the copy was announced with its notice, and the expiry is announced once (tick)
        const countdown = el('p', this.countdownText(), 'countdown muted');
        countdown.dataset.countdown = '';
        box.append(countdown);
      }
      if (this.notice.action === 'open-app') {
        box.append(button(t('popup_openHatchlock'), () => void this.run({ type: 'open-app' }), 'secondary',
          'notice-open-app'));
      } else if (this.notice.action === 'settings') {
        box.append(button(t('popup_openSettings'), () => this.options.openSettings()));
      }
      root.append(box);
    }
    switch (view.kind) {
      case 'no-host':
        this.message(root, t('view_noHost'), t('view_noHostDetail'));
        break;
      case 'host-failed':
        this.hostFailed(root);
        break;
      case 'not-running':
        this.message(root, t('view_notRunning'));
        root.append(button(t('popup_start'), () => void this.run({ type: 'start' }), 'primary'));
        break;
      case 'locked':
        this.message(root, t('view_locked'), t('view_lockedDetail'));
        root.append(button(t('popup_openHatchlock'), () => void this.run({ type: 'open-app' }), 'primary'));
        break;
      case 'unpaired':
        this.message(root, t('view_unpaired'), t('view_unpairedDetail'));
        root.append(button(t('popup_connect'), () => void this.run({ type: 'pair-begin' }), 'primary'));
        break;
      case 'pairing':
        this.pairing(root, view.attemptsLeft);
        break;
      case 'revoked':
        this.message(root, t('view_revoked'));
        root.append(button(t('popup_connectAgain'), () => void this.run({ type: 'pair-begin' }), 'primary'),
          button(t('popup_forget'), () => void this.run({ type: 'forget' })));
        break;
      case 'rogue':
        this.message(root, t('view_rogue'), t('view_rogueDetail'));
        this.footer(root);
        break;
      case 'no-access':
        this.message(root, t('view_noAccess'), t('view_noAccessDetail'));
        this.footer(root);
        break;
      case 'ask': {
        // nothing of the page was read and nothing went to the app: only this click does that
        const host = displayHost(view.page.host);
        this.message(root, t('panel_ask', { host }));
        root.append(button(t('panel_showLogins', { host }), () => void this.requestView(view.page.origin), 'primary', 'show-logins'));
        break;
      }
      case 'error':
        this.message(root, messageOf(view.code));
        root.append(button(t('popup_tryAgain'), () => void this.reload()));
        break;
      case 'ready':
        this.ready(root, view);
        this.footer(root);
        break;
    }
  }

  /**
   * The relay ended before it answered. The browser gives no exit code, so the causes cannot be told apart: the
   * popup lists the likely ones, each with its action (the relay also refuses to start when Java option variables
   * in the browser's environment weaken its JVM; the reason is in the browser's log of native hosts).
   */
  private hostFailed(root: HTMLElement): void {
    this.message(root, t('view_hostFailed'), t('view_hostFailedDetail'));
    const list = el('ul', undefined, 'hints muted');
    for (const hint of [t('view_hostFailedRetry'), t('view_hostFailedJava'), t('view_hostFailedSetup')]) {
      list.append(el('li', hint));
    }
    root.append(list);
  }

  private message(root: HTMLElement, title: string, detail?: string): void {
    root.append(el('p', title, 'title'));
    if (detail !== undefined) {
      root.append(el('p', detail, 'muted'));
    }
  }

  private pairing(root: HTMLElement, attemptsLeftCount: number): void {
    this.message(root, t('pairing_title'), `${t('pairing_checkName')} ${attemptsLeft(attemptsLeftCount)}`);
    const form = el('form');
    const label = el('label', t('pairing_codeLabel'));
    const input = el('input');
    input.name = 'code';
    input.inputMode = 'numeric';
    input.autocomplete = 'off';
    input.maxLength = 6;
    input.pattern = '[0-9]{6}';
    input.required = true;
    input.spellcheck = false;
    input.dataset.focus = 'code';
    if (this.notice?.urgent === true) {
      // the error above (a wrong code) belongs to this field, and the focus goes back to it
      input.setAttribute('aria-invalid', 'true');
      this.pendingFocus = '|code';
      const error = root.querySelector('.notice p');
      if (error !== null) {
        error.id = 'code-error';
        input.setAttribute('aria-describedby', error.id);
      }
    }
    label.append(input);
    const submit = el('button', t('pairing_submit'), 'primary');
    submit.type = 'submit';
    submit.dataset.focus = 'pair-submit';
    form.append(label, submit, button(t('common_cancel'), () => void this.run({ type: 'pair-cancel' }), 'secondary',
      'pair-cancel'));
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
      this.message(root, this.pageProblemText(view.pageProblem));
      if (view.pageProblem === 'no-grant' && this.options.panel === true) {
        // a click here grants nothing: it only asks again, after the user invoked Hatchlock on the page
        root.append(button(t('panel_checkAgain'), () => void this.reload(), 'secondary', 'check-again'));
      }
      return;
    }
    root.append(el('p', hostWithPort(page), 'host'));
    if (page.scheme === 'http') {
      root.append(el('p', t('ready_http'), 'warning'));
    }
    // a login form in a frame that is not filled (concept 6.6): said, nothing offered for it
    if (view.frameRefused?.reason === 'other-site') {
      // the frame's site in full (Unicode and punycode; scheme and port unless https on its default port), set off
      // as a host, the same in the text and on the button that opens it
      const site = frameSiteText(view.frameRefused.origin);
      const box = el('div', undefined, 'notice');
      box.append(withHost(el('p'), (host) => t('ready_frameOtherSite', { host }), site));
      if (view.frameRefused.openable === true) {
        // guarded like Fill: a page that opens Hatchlock just before a click must not have it land here
        box.append(withHost(this.guardedButton(t('ready_frameOpenTab', { host: site }),
          () => void this.run({ type: 'open-frame-tab' }), 'secondary', 'frame-open-tab'),
        (host) => t('ready_frameOpenTab', { host }), site));
      }
      root.append(box);
    } else if (view.frameRefused !== undefined) {
      root.append(el('p', t('ready_frameRefused'), 'notice'));
    }
    if (view.codeOffer !== undefined) {
      this.codeOffer(root, view.codeOffer, view.vaults);
    }
    const any = view.vaults.some((v) => v.candidates.length > 0);
    const lookalikes = any ? [] : lookalikesOf(view.vaults);
    for (const lookalike of lookalikes) {
      this.lookalike(root, lookalike, page.host);
    }
    if (view.lookupProblem !== null) {
      const box = el('div', undefined, 'notice');
      box.append(el('p', view.lookupProblem === 'CONFIRM_IN_APP' ? t('ready_lookupMoreInApp')
        : messageOf(view.lookupProblem)));
      if (view.lookupProblem === 'CONFIRM_IN_APP') {
        box.append(button(t('popup_openHatchlock'), () => void this.run({ type: 'open-app' }), 'secondary',
          'lookup-open-app'));
      }
      root.append(box);
    }
    if (view.locked > 0) {
      root.append(el('p', view.locked === 1 ? t('ready_lockedOne') : t('ready_lockedOther', { count: view.locked }),
        'muted'));
    }
    if (view.noAccess > 0) {
      root.append(el('p', view.noAccess === 1 ? t('ready_noAccessOne')
        : t('ready_noAccessOther', { count: view.noAccess }), 'muted'));
    }
    if (!any && lookalikes.length === 0 && view.lookupProblem === null) {
      root.append(el('p', t('ready_noLogins', { host: displayHost(page.host) }), 'muted'));
    }
    if (!any && !lookalikes.some((l) => l.kind === 'strong') && view.lookupProblem === null
      && view.vaults.length > 0) {
      this.search(root, view.vaults);
    }
    for (const vault of view.vaults) {
      if (vault.candidates.length > 0) {
        this.vault(root, vault, page.host, view.vaults.length > 1);
      }
    }
    this.items(root, view);
    if (view.vaults.length > 0) {
      this.writes(root, view.vaults, page.host);
    }
  }

  /**
   * The cards and identities for the page's payment or address form (concept 5.7), only the kinds it has fields
   * for: a title, a card's brand and last four digits, and whether it is protected, and the parts the form will
   * receive. *Fill* is guarded like every fill; an identity's birth date, address and phone, and every fill on an
   * http page, need a second click naming them. Nothing of the entry's fields is in the popup.
   */
  private items(root: HTMLElement, view: Extract<View, { kind: 'ready' }>): void {
    const vaults = view.vaults;
    const page = view.page;
    if (page === null) {
      return;
    }
    const named = vaults.filter((v) => (v.cards?.length ?? 0) + (v.identities?.length ?? 0) > 0).length > 1;
    const weak = lookalikesOf(vaults).filter((l) => l.kind === 'weak');
    for (const [kind, heading] of [['card', 'items_cards'], ['identity', 'items_identities']] as const) {
      const lists = vaults.map((v) => ({ vault: v, items: (kind === 'card' ? v.cards : v.identities) ?? [] }))
        .filter((x) => x.items.length > 0);
      if (lists.length === 0) {
        continue;
      }
      const parts = view.formParts?.[kind] ?? [];
      const section = el('section', undefined, 'items');
      const id = `items-${kind}`;
      section.setAttribute('aria-labelledby', id);
      const h = el('h2', t(heading), 'subheading');
      h.id = id;
      section.append(h);
      const receives = el('p', t('items_receives', { parts: partsText(parts) }), 'muted');
      receives.id = `${id}-parts`;
      section.append(receives);
      for (const l of weak) {
        section.append(el('p', t('lookalike_weak', { site: displayHost(l.host) }), 'notice lookalike-weak'));
      }
      if (kind === 'identity' && page.scheme === 'http') {
        section.append(el('p', t('items_notSecure'), 'warning'));
      }
      for (const { vault, items } of lists) {
        if (named) {
          section.append(el('h3', vault.vault, 'subheading'));
        }
        const ul = el('ul');
        for (const item of items) {
          ul.append(this.itemEntry(item, parts, page.scheme, receives.id));
        }
        section.append(ul);
        if (vault.itemsTruncated === true) {
          section.append(el('p', t('items_truncated'), 'muted'));
        }
      }
      root.append(section);
    }
  }

  private itemEntry(item: ItemView, parts: readonly string[], scheme: 'http' | 'https', partsId: string):
    HTMLLIElement {
    const li = el('li');
    li.dataset.key = `${item.instance}:${item.ref}`;
    const id = `entry-${++this.entryIds}`;
    const title = el('span', item.title === '' ? t('entry_noTitle') : item.title, 'entry-title');
    title.id = `${id}-title`;
    li.append(title);
    let describedBy = `${title.id} ${partsId}`;
    if (item.kind === 'card' && (item.brand !== '' || item.last4 !== '')) {
      const detail = [item.brand, item.last4 === '' ? '' : t('item_cardEnding', { last4: item.last4 })]
        .filter((x) => x !== '').join(' ');
      const card = el('span', detail, 'entry-user');
      card.id = `${id}-card`;
      li.append(card);
      describedBy += ` ${card.id}`;
    }
    if (item.reprompt) {
      li.append(el('span', t('entry_protected'), 'badge'));
    }
    if (this.confirmingItem === item) {
      const box = el('div', undefined, 'confirm');
      const asked = scheme === 'http' ? parts.filter((p) => !PLAIN_HTTP_PARTS.has(p))
        : parts.filter((p) => SENSITIVE_PARTS.has(p));
      const question = el('p', asked.length === 0 ? t('confirm_itemHttp')
        : t('confirm_itemParts', { parts: partsText(asked) }));
      question.id = `${id}-confirm`;
      box.append(question);
      if (scheme === 'http') {
        box.append(el('p', t('items_notSecure'), 'warning'));
      }
      box.append(
        this.guardedButton(t('action_fill'), () => {
          this.confirmingItem = null;
          void this.run({ type: 'fill-item', instance: item.instance, ref: item.ref, confirmed: true });
        }, 'primary', 'confirm-fill-item', question.id),
        button(t('common_cancel'), () => {
          this.confirmingItem = null;
          this.pendingFocus = `${li.dataset.key ?? ''}|fill-item`;
          this.render();
        }, 'secondary', 'confirm-cancel'));
      li.append(box);
      return li;
    }
    const actions = el('div', undefined, 'actions');
    actions.append(this.guardedButton(t('action_fill'), () => {
      if (item.kind === 'identity' && needsSecondClick(parts, scheme)) {
        this.confirmingItem = item;
        this.pendingFocus = `${li.dataset.key ?? ''}|confirm-fill-item`;
        this.render();
        return;
      }
      void this.run({ type: 'fill-item', instance: item.instance, ref: item.ref, confirmed: false });
    }, 'primary', 'fill-item', describedBy));
    li.append(actions);
    return li;
  }

  /**
   * The login just filled on this tab, first, on a page that asks for its one-time code: *Fill code* at once,
   * without choosing it again (guarded like every fill). Only an offer: nothing is filled without this click.
   */
  private codeOffer(root: HTMLElement, offer: CodeOffer, vaults: readonly VaultView[]): void {
    const c = vaults.flatMap((v) => v.candidates).find((x) => x.instance === offer.instance && x.ref === offer.ref);
    if (c === undefined) {
      return;
    }
    const section = el('section', undefined, 'code-offer');
    section.setAttribute('aria-labelledby', 'code-offer-heading');
    section.dataset.key = `offer:${c.instance}:${c.ref}`;
    const heading = el('h2', t('offer_heading'), 'subheading');
    heading.id = 'code-offer-heading';
    const text = el('p', c.username === '' ? t('offer_text', { title: c.title === '' ? t('entry_noTitle') : c.title })
      : t('offer_textUser', { title: c.title === '' ? t('entry_noTitle') : c.title, username: c.username }));
    text.id = 'code-offer-text';
    section.append(heading, text, this.guardedButton(t('action_fillCode'), () => void this.run({ type: 'fill-code',
      instance: c.instance, ref: c.ref }), 'primary', 'offer-fill-code', text.id));
    root.append(section);
  }

  /**
   * *Search in Hatchlock* (concept 5.6): a page without a login (another domain, an app's login, a new sign-in
   * page) lets the user choose one in the app, never here: the popup sends only the page's origin. Not on a page
   * that imitates a saved site, which keeps its warning.
   */
  private search(root: HTMLElement, vaults: readonly VaultView[]): void {
    const box = el('div', undefined, 'pick');
    box.append(el('p', t('pick_hint'), 'muted'));
    const actions = el('div', undefined, 'actions');
    for (const vault of vaults) {
      actions.append(this.guardedButton(vaults.length > 1 ? t('action_pickIn', { vault: vault.vault })
        : t('action_pick'), () => void this.run({ type: 'pick', instance: vault.instance }), 'secondary',
      `pick-${vault.instance}`));
    }
    box.append(actions);
    root.append(box);
  }

  // ------------------------------------------------------------------ save and generate (concept 9)

  /**
   * *Save this login* and *Generate a password for this site*: each only on a click (guarded like Fill), each
   * answered by the app's proposal, which names the login it creates or changes and waits for *Confirm*.
   */
  private writes(root: HTMLElement, vaults: readonly VaultView[], pageHost: string): void {
    const section = el('section', undefined, 'writes');
    section.setAttribute('aria-labelledby', 'writes-heading');
    const heading = el('h2', t('write_heading'), 'subheading');
    heading.id = 'writes-heading';
    section.append(heading);
    const instances = vaults.map((v) => v.instance);
    if (this.writeInstance === null || !instances.includes(this.writeInstance)) {
      this.writeInstance = instances[0] ?? null;
    }
    const instance = this.writeInstance;
    if (instance === null) {
      return;
    }
    if (this.proposal !== null) {
      this.proposalBox(section, this.proposal, pageHost);
    } else if (this.generating !== null) {
      this.generateForm(section, instance);
    } else {
      if (vaults.length > 1) {
        const label = el('label', t('write_vault'));
        const select = el('select');
        select.dataset.focus = 'write-vault';
        for (const vault of vaults) {
          const option = el('option', vault.vault);
          option.value = vault.instance;
          option.selected = vault.instance === instance;
          select.append(option);
        }
        select.addEventListener('change', () => {
          this.writeInstance = select.value;
        });
        label.append(select);
        section.append(label);
      }
      const actions = el('div', undefined, 'actions');
      actions.append(
        this.guardedButton(t('action_save'), () => void this.run({ type: 'save', instance: this.writeInstance
          ?? instance }), 'secondary', 'save'),
        this.guardedButton(t('action_generate'), () => void this.run({ type: 'generate-prepare' }), 'secondary',
          'generate'));
      section.append(actions);
    }
    root.append(section);
  }

  private proposalBox(section: HTMLElement, p: ProposalView, pageHost: string): void {
    const box = el('div', undefined, 'confirm');
    const host = displayHost(p.host);
    const user = p.username === '' ? t('proposal_noUsername') : p.username;
    const key: Parameters<typeof t>[0] = p.kind === 'save'
      ? p.action === 'create' ? 'proposal_saveCreate' : 'proposal_saveUpdate'
      : p.action === 'create' ? 'proposal_generateCreate' : 'proposal_generateUpdate';
    const question = el('p', t(key as 'proposal_saveCreate', { title: p.title, username: user, host }));
    question.id = 'proposal-question';
    box.append(question);
    if (p.action === 'update') {
      box.append(el('p', t('proposal_previousKept'), 'muted'));
    }
    if (p.lookalike !== null) {
      box.append(el('p', t('lookalike_weak', { site: displayHost(p.lookalike) }), 'notice lookalike-weak'));
    }
    if (p.host !== pageHost) {
      return; // never: the background checks that the proposal is this page's
    }
    box.append(
      this.guardedButton(t('action_confirm'), () => void this.run({ type: 'write-confirm', instance: p.instance,
        token: p.token }), 'primary', 'write-confirm', question.id),
      button(t('common_cancel'), () => {
        this.pendingFocus = '|save';
        void this.run({ type: 'write-cancel', instance: p.instance, token: p.token });
      }, 'secondary', 'write-cancel'));
    section.append(box);
  }

  /** Username (suggested from the page, editable) and the generator's options, the app's defaults preset. */
  private generateForm(section: HTMLElement, instance: string): void {
    const form = el('form', undefined, 'generate');
    const userLabel = el('label', t('generate_username'));
    const username = el('input');
    username.name = 'username';
    username.autocomplete = 'off';
    username.spellcheck = false;
    username.maxLength = MAX_USERNAME;
    username.value = this.generating?.username ?? '';
    username.dataset.focus = 'generate-username';
    userLabel.append(username);

    const modes = el('fieldset');
    modes.append(el('legend', t('generate_kind')));
    const radio = (value: string, text: string, checked: boolean): HTMLInputElement => {
      const label = el('label', undefined, 'check');
      const input = el('input');
      input.type = 'radio';
      input.name = 'mode';
      input.value = value;
      input.checked = checked;
      input.dataset.focus = `mode-${value}`;
      label.append(input, document.createTextNode(text));
      modes.append(label);
      return input;
    };
    const characters = radio('characters', t('generate_characters'), true);
    radio('words', t('generate_words'), false);

    const lengthLabel = el('label', t('generate_length'));
    const length = el('input');
    length.type = 'number';
    length.name = 'length';
    length.min = String(GENERATE_LIMITS.minLength);
    length.max = String(GENERATE_LIMITS.maxLength);
    length.value = String(GENERATE_DEFAULTS.length);
    length.dataset.focus = 'generate-length';
    lengthLabel.append(length);
    const classes = el('fieldset');
    classes.append(el('legend', t('generate_classes')));
    const boxes: [string, HTMLInputElement][] = [];
    for (const [letter, key] of [['l', 'generate_lower'], ['u', 'generate_upper'], ['d', 'generate_digits'],
      ['s', 'generate_symbols']] as const) {
      const label = el('label', undefined, 'check');
      const input = el('input');
      input.type = 'checkbox';
      input.name = `class-${letter}`;
      input.checked = GENERATE_DEFAULTS.classes.includes(letter);
      input.dataset.focus = `class-${letter}`;
      label.append(input, document.createTextNode(t(key)));
      classes.append(label);
      boxes.push([letter, input]);
    }
    const wordsLabel = el('label', t('generate_wordCount'));
    const words = el('input');
    words.type = 'number';
    words.name = 'words';
    words.min = String(GENERATE_LIMITS.minWords);
    words.max = String(GENERATE_LIMITS.maxWords);
    words.value = String(GENERATE_DEFAULTS.words);
    words.dataset.focus = 'generate-words';
    wordsLabel.append(words);
    form.append(userLabel, modes, lengthLabel, classes, wordsLabel, el('p', t('generate_defaults'), 'muted'));

    const submit = this.guardedButton(t('action_generateSubmit'), () => {
      const options: GenerateOptions = characters.checked
        ? { mode: 'characters', length: Number(length.value),
          classes: boxes.filter(([, b]) => b.checked).map(([l]) => l).join('') }
        : { mode: 'words', words: Number(words.value) };
      if (options.mode === 'characters' && (options.classes === '' || !Number.isInteger(options.length)
        || options.length < GENERATE_LIMITS.minLength || options.length > GENERATE_LIMITS.maxLength)
        || options.mode === 'words' && (!Number.isInteger(options.words) || options.words < GENERATE_LIMITS.minWords
        || options.words > GENERATE_LIMITS.maxWords)) {
        this.setNotice({ text: t('err_invalidOptions'), action: null, urgent: true });
        this.render();
        return;
      }
      void this.run({ type: 'generate', instance, username: username.value, options });
    }, 'primary', 'generate-submit');
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      submit.click();
    });
    form.append(submit, button(t('common_cancel'), () => {
      this.generating = null;
      this.pendingFocus = '|generate';
      this.render();
    }, 'secondary', 'generate-cancel'));
    section.append(form);
  }

  private lookalikeTexts(lookalike: LookalikeView, pageHost: string): [string, string] {
    const site = displayHost(lookalike.host);
    return [t('lookalike_title', { site }), t('lookalike_detail', { page: displayHost(pageHost), site })];
  }

  /**
   * What the popup says on a page that resembles a saved site (concept 6.4), with both hosts and the punycode of
   * an A-label host, so the difference is visible. A strong resemblance is a warning (announced as an alert); a
   * weak one, which may be a sister site, a calm notice. Nothing to fill and no button.
   */
  private lookalike(root: HTMLElement, lookalike: LookalikeView, pageHost: string): void {
    if (lookalike.kind === 'weak') {
      root.append(el('p', t('lookalike_weak', { site: displayHost(lookalike.host) }), 'notice lookalike-weak'));
      return;
    }
    const [title, detail] = this.lookalikeTexts(lookalike, pageHost);
    const box = el('div', undefined, 'lookalike');
    box.append(el('p', title, 'lookalike-title'));
    box.append(el('p', detail));
    root.append(box);
  }

  private vault(root: HTMLElement, vault: VaultView, pageHost: string, named: boolean): void {
    const section = el('section');
    section.setAttribute('aria-label', vault.vault);
    if (named) {
      section.append(el('h2', vault.vault));
    }
    // the login chosen in the app for this page (match picked, listed first) goes with the page's own logins
    const exact = vault.candidates.filter((c) => c.match !== 'site');
    const site = vault.candidates.filter((c) => c.match === 'site');
    if (exact.length > 0) {
      section.append(this.list(exact, pageHost));
    }
    if (site.length > 0) {
      // a sub-heading of the vault's heading, or the first heading level below the popup's title (no skipped level)
      section.append(el(named ? 'h3' : 'h2', t('vault_otherAddresses'), 'subheading'), this.list(site, pageHost));
    }
    if (vault.healthUnavailable === true && vault.candidates.some((c) => !c.reprompt)) {
      section.append(el('p', t('health_notChecked'), 'muted'));
    }
    if (vault.truncated) {
      section.append(el('p', t('vault_truncated'), 'muted'));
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
    li.dataset.key = `${c.instance}:${c.ref}`;
    // the buttons of an item are described by its title and username: "Fill" alone does not say which login
    const id = `entry-${++this.entryIds}`;
    const title = el('span', c.title === '' ? t('entry_noTitle') : c.title, 'entry-title');
    title.id = `${id}-title`;
    li.append(title);
    let describedBy = title.id;
    if (c.username !== '') {
      const user = el('span', c.username, 'entry-user');
      user.id = `${id}-user`;
      li.append(user);
      describedBy += ` ${user.id}`;
    }
    if (c.matchedHost !== pageHost) {
      li.append(el('span', t('entry_from', { host: displayHost(c.matchedHost) }), 'entry-host'));
    }
    if (c.match === 'picked') {
      li.append(el('span', t('entry_picked'), 'badge'));
    }
    if (c.reprompt) {
      li.append(el('span', t('entry_protected'), 'badge'));
    }
    if (c.health.length > 0 && !c.reprompt) {
      li.append(this.health(c, id, describedBy));
    }
    if (this.confirming?.candidate === c) {
      const action = this.confirming.action;
      const texts = CONFIRM[action];
      const box = el('div', undefined, 'confirm');
      const hosts = { from: displayHost(c.matchedHost), to: displayHost(pageHost) };
      const question = el('p', t(texts.question as 'confirm_fill', hosts));
      question.id = `${id}-confirm`;
      box.append(question);
      box.append(
        this.guardedButton(t(texts.label as 'action_fill'), () => {
          this.confirming = null;
          void this.run(action === 'fill' ? { type: 'fill', instance: c.instance, ref: c.ref, confirmed: true }
            : { type: 'copy', instance: c.instance, ref: c.ref, what: action, confirmed: true });
        }, 'primary', action === 'fill' ? 'confirm-fill' : `confirm-${texts.opener}`, question.id),
        button(t('common_cancel'), () => {
          this.confirming = null;
          this.pendingFocus = `${li.dataset.key ?? ''}|${texts.opener}`;
          this.render();
        }, 'secondary', 'confirm-cancel'));
      li.append(box);
      return li;
    }
    /** A site match needs a second click on a confirmation naming both hosts (a fill, a password, a code). */
    const confirmFirst = (action: ConfirmAction): boolean => {
      if (c.match !== 'site') {
        return false;
      }
      this.confirming = { candidate: c, action };
      this.pendingFocus = `${li.dataset.key ?? ''}|${action === 'fill' ? 'confirm-fill' : `confirm-${CONFIRM[action].opener}`}`;
      this.render();
      return true;
    };
    const actions = el('div', undefined, 'actions');
    actions.append(this.guardedButton(t('action_fill'), () => {
      if (!confirmFirst('fill')) {
        void this.run({ type: 'fill', instance: c.instance, ref: c.ref, confirmed: false });
      }
    }, 'primary', 'fill', describedBy));
    if (c.hasTotp) {
      actions.append(this.guardedButton(t('action_fillCode'), () => void this.run({ type: 'fill-code',
        instance: c.instance, ref: c.ref }), undefined, 'fill-code', describedBy));
    }
    // the app copies: the value never comes into this popup (concept 5.3); Fill stays the main button, the copies
    // are secondary (a copy reaches the whole system's clipboard, a fill only the checked field)
    const copy = (what: CopyWhat, label: MessageKey, focus: string): HTMLButtonElement => this.guardedButton(
      t(label), () => {
        if (what === 'username' || !confirmFirst(what)) {
          void this.run({ type: 'copy', instance: c.instance, ref: c.ref, what, confirmed: false });
        }
      }, 'secondary', focus, describedBy);
    if (c.username !== '') {
      actions.append(copy('username', 'action_copyUsername', 'copy-username'));
    }
    actions.append(copy('password', 'action_copyPassword', 'copy-password'));
    if (c.hasTotp) {
      actions.append(copy('totp', 'action_copyCode', 'copy-code'));
    }
    li.append(actions);
    return li;
  }

  /**
   * The app's password check of a login: a labelled list of text badges and *Open in Hatchlock*, which opens the
   * app's check at this login (only the ref goes; the app shows the details, the popup never gets more than flags).
   */
  private health(c: CandidateView, id: string, describedBy: string): HTMLElement {
    const box = el('div', undefined, 'health');
    const list = el('ul', undefined, 'health-flags');
    list.id = `${id}-health`;
    list.setAttribute('aria-label', t('health_label'));
    for (const flag of c.health) {
      list.append(el('li', t(HEALTH_TEXT[flag]), 'badge badge-health'));
    }
    const open = button(t('action_openHealth'), () => void this.run({ type: 'open-health', instance: c.instance,
      ref: c.ref }), 'link', 'open-health');
    open.setAttribute('aria-describedby', `${describedBy} ${list.id}`);
    box.append(list, open);
    return box;
  }

  private footer(root: HTMLElement): void {
    const footer = el('footer');
    if (this.confirmingDisconnect) {
      const question = el('p', t('disconnect_confirm'));
      question.id = 'disconnect-question';
      footer.append(question,
        this.guardedButton(t('action_disconnect'), () => {
          this.confirmingDisconnect = false;
          void this.run({ type: 'disconnect' });
        }, 'danger', 'disconnect-yes', question.id),
        button(t('common_cancel'), () => {
          this.confirmingDisconnect = false;
          this.pendingFocus = '|disconnect';
          this.render();
        }, 'secondary', 'disconnect-cancel'));
    } else {
      footer.append(this.guardedButton(t('action_disconnectBrowser'), () => {
        this.confirmingDisconnect = true;
        this.pendingFocus = '|disconnect-yes';
        this.render();
      }, 'link', 'disconnect'));
    }
    root.append(footer);
  }
}
