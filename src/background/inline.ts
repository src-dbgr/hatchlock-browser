/**
 * The background's side of the inline menu (concept 7.4):
 *
 * - **Registration:** the content script `inline.js` is registered (top frame, `document_idle`) only while the menu
 *   is on in the settings and the optional permission to access websites is granted, and unregistered as soon as
 *   either is not the case (setting turned off, permission removed in the browser's extension settings).
 * - **Opening:** the content script's one request, `inline-open`, is accepted only from our content script in the
 *   top frame of a tab whose current URL has the sender's origin, at most once a second and ten times a minute. It
 *   opens the toolbar popup where the browser allows it (`action.openPopup`), else a small extension window with
 *   the popup page for that tab. The fill then happens there, through the popup's path with all its checks; the
 *   content script never gets anything but the answer whether something opened.
 * - **The window's sender gate:** an extension window has a tab, so the toolbar popup's gate (no tab) does not
 *   apply. The window's page is accepted only with the exact URL the background opened it with (a fresh random
 *   token and the target tab id), from exactly the tab of the window it created, while that window is open, and its
 *   `view` only for the target tab.
 */

import type { InlineOpenAnswer, InlineOpenRequest, Request } from '../shared/messages';
import { pageOf } from '../shared/origin';
import { INLINE_MENU_ORIGINS, inlineMenuActive, type PermissionsApi, type Settings } from '../shared/settings';
import type { Sender } from './wiring';

export const INLINE_SCRIPT_ID = 'hatchlock-inline-menu';

/** The registration of the content script. */
export const INLINE_SCRIPT = Object.freeze({
  id: INLINE_SCRIPT_ID,
  matches: [...INLINE_MENU_ORIGINS],
  js: ['inline.js'],
  runAt: 'document_idle' as const,
  allFrames: false,
});

/** The part of `scripting` that registers content scripts. */
export interface ContentScripts {
  getRegisteredContentScripts(filter: { ids: string[] }): Promise<{ id: string }[]>;
  registerContentScripts(scripts: (typeof INLINE_SCRIPT)[]): Promise<void>;
  unregisterContentScripts(filter: { ids: string[] }): Promise<void>;
}

/**
 * Keeps the registration in line with the settings and the permission. `sync` runs one at a time; call it at
 * start, when the settings change and when a permission is added or removed.
 */
export class InlineRegistration {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly scripting: ContentScripts, private readonly permissions: Pick<PermissionsApi, 'contains'>,
    private readonly settings: () => Promise<Settings>) {
  }

  /** Registers or unregisters; resolves to whether the script is registered afterwards (false if that failed). */
  sync(): Promise<boolean> {
    const next = this.chain.then(() => this.apply());
    this.chain = next.catch(() => undefined);
    return next.catch(() => false);
  }

  private async apply(): Promise<boolean> {
    const want = await inlineMenuActive(await this.settings(), this.permissions);
    const registered = (await this.scripting.getRegisteredContentScripts({ ids: [INLINE_SCRIPT_ID] }))
      .some((s) => s.id === INLINE_SCRIPT_ID);
    if (want && !registered) {
      await this.scripting.registerContentScripts([{ ...INLINE_SCRIPT, matches: [...INLINE_SCRIPT.matches],
        js: [...INLINE_SCRIPT.js] }]);
    } else if (!want && registered) {
      await this.scripting.unregisterContentScripts({ ids: [INLINE_SCRIPT_ID] });
    }
    return want;
  }
}

// ------------------------------------------------------------------ opening the extension's UI

/** The tab as the tabs API reports it. */
export interface InlineTab {
  readonly id?: number | undefined;
  readonly windowId?: number | undefined;
  readonly active: boolean;
  readonly url?: string | undefined;
}

export interface CreatedWindow {
  readonly id?: number | undefined;
  readonly tabs?: readonly { readonly id?: number | undefined }[] | undefined;
}

export interface WindowCreate {
  url: string;
  type: 'popup';
  width: number;
  height: number;
  focused: boolean;
  left?: number;
  top?: number;
}

export interface InlineApis {
  readonly runtimeId: string;
  /** `runtime.getURL('popup.html')`. */
  readonly popupUrl: string;
  readonly tabs: { get(tabId: number): Promise<InlineTab> };
  /** `action.openPopup`, where the browser has it (Chrome 127 and later; Firefox only within a user action). */
  readonly openPopup?: ((options: { windowId: number }) => Promise<void>) | undefined;
  readonly windows: {
    create(options: WindowCreate): Promise<CreatedWindow | undefined>;
    remove(windowId: number): Promise<void>;
  };
  readonly permissions: Pick<PermissionsApi, 'contains'>;
  readonly settings: () => Promise<Settings>;
  readonly now: () => number;
  /** A fresh random token (128 bits, URL-safe). */
  readonly token: () => string;
}

/** The extension window's size (the popup page's layout is 320 to 400 pixels wide). */
export const WINDOW_WIDTH = 380;
export const WINDOW_HEIGHT = 560;
/** Rate limit of `inline-open`. */
export const OPEN_MIN_INTERVAL_MS = 1000;
export const OPEN_MAX_PER_MINUTE = 10;
/** The window's page must make its first request within this time, and may then be idle at most `IDLE_MS`. */
export const CLAIM_MS = 30_000;
export const WINDOW_IDLE_MS = 10 * 60_000;

interface Expectation {
  readonly token: string;
  readonly targetTabId: number;
  /** The window and its one tab, once `windows.create` answered; null if it failed. */
  readonly window: Promise<{ readonly windowId: number; readonly popupTabId: number } | null>;
  expires: number;
}

/** A token as `token()` makes it: URL-safe base64 of 16 bytes or more. */
const TOKEN = /^[A-Za-z0-9_-]{22,64}$/;

/**
 * The content script's sender, as far as it can be judged without asking: our extension, the top frame (frameId
 * 0) of a tab, a http(s) page, and where the browser reports the document's origin (`sender.origin`, Chrome) that
 * origin. Never an extension page (an extension window also has a tab and frameId 0, but no http(s) URL).
 */
export function isFromInlineScript(sender: Sender, runtimeId: string): boolean {
  const tab = sender.tab;
  if (sender.id !== runtimeId || sender.frameId !== 0 || typeof tab !== 'object' || tab === null
    || !Number.isSafeInteger(tab.id) || (tab.id ?? -1) < 0) {
    return false;
  }
  const page = pageOf(sender.url);
  return page !== null && (sender.origin === undefined || sender.origin === page.origin);
}

export class InlineOpener {
  private recent: number[] = [];
  private expectation: Expectation | null = null;

  constructor(private readonly apis: InlineApis) {
  }

  /**
   * Opens the extension's UI for the sender's tab, or does nothing: when the menu is not in effect, the tab's
   * current URL does not have the sender's origin (the tab navigated, or the message did not come from its top
   * document), the tab is not the active one of its window, or the rate limit is reached.
   */
  async open(sender: Sender, request: InlineOpenRequest): Promise<InlineOpenAnswer> {
    const none: InlineOpenAnswer = { opened: null };
    if (!isFromInlineScript(sender, this.apis.runtimeId) || !this.allowed()) {
      return none;
    }
    if (!(await inlineMenuActive(await this.apis.settings(), this.apis.permissions))) {
      return none;
    }
    const tabId = sender.tab?.id ?? -1;
    let tab: InlineTab;
    try {
      tab = await this.apis.tabs.get(tabId);
    } catch {
      return none;
    }
    const origin = pageOf(sender.url)?.origin;
    if (!tab.active || tab.id !== tabId || origin === undefined || pageOf(tab.url)?.origin !== origin
      || !Number.isSafeInteger(tab.windowId)) {
      return none;
    }
    const windowId = tab.windowId as number;
    if (this.apis.openPopup !== undefined) {
      try {
        await this.apis.openPopup({ windowId });
        return { opened: 'popup' };
      } catch {
        // not allowed here (Firefox outside a user action, no focused window …): the window instead
      }
    }
    return (await this.openWindow(tabId, request)) ? { opened: 'window' } : none;
  }

  private allowed(): boolean {
    const now = this.apis.now();
    this.recent = this.recent.filter((t) => now - t < 60_000);
    const last = this.recent[this.recent.length - 1];
    if ((last !== undefined && now - last < OPEN_MIN_INTERVAL_MS) || this.recent.length >= OPEN_MAX_PER_MINUTE) {
      return false;
    }
    this.recent.push(now);
    return true;
  }

  /** The extension window for one tab; an earlier one is closed. */
  private async openWindow(targetTabId: number, request: InlineOpenRequest): Promise<boolean> {
    this.closeWindow();
    const token = this.apis.token();
    if (!TOKEN.test(token)) {
      return false;
    }
    const url = `${this.apis.popupUrl}?tab=${targetTabId}&t=${token}`;
    const base: WindowCreate = { url, type: 'popup', width: WINDOW_WIDTH, height: WINDOW_HEIGHT, focused: true };
    const create = async (): Promise<{ windowId: number; popupTabId: number } | null> => {
      let created: CreatedWindow | undefined;
      try {
        created = await this.apis.windows.create(request.anchor === null ? base
          : { ...base, left: request.anchor.x, top: request.anchor.y });
      } catch {
        // a position the browser refuses (off screen): wherever it puts the window
        created = request.anchor === null ? undefined : await this.apis.windows.create(base).catch(() => undefined);
      }
      const popupTabId = created?.tabs?.length === 1 ? created.tabs[0]?.id : undefined;
      return created?.id !== undefined && popupTabId !== undefined ? { windowId: created.id, popupTabId } : null;
    };
    // the expectation exists before the window does: its page may send before windows.create answers
    const expectation: Expectation = { token, targetTabId, window: create(), expires: this.apis.now() + CLAIM_MS };
    this.expectation = expectation;
    const window = await expectation.window;
    if (window === null && this.expectation === expectation) {
      this.expectation = null;
    }
    return window !== null;
  }

  private closeWindow(): void {
    const old = this.expectation;
    this.expectation = null;
    void old?.window.then((w) => {
      if (w !== null) {
        return this.apis.windows.remove(w.windowId);
      }
      return undefined;
    }).catch(() => undefined);
  }

  /** `windows.onRemoved`: the window's expectation ends with it. */
  windowClosed(windowId: number): void {
    const e = this.expectation;
    if (e === null) {
      return;
    }
    void e.window.then((w) => {
      if (w?.windowId === windowId && this.expectation === e) {
        this.expectation = null;
      }
    });
  }

  /**
   * Whether a sender may be our extension window at all (cheap, synchronous): our id, a tab, and a URL that is the
   * popup page with a query. `admit` decides.
   */
  mayBeWindow(sender: Sender): boolean {
    return sender.id === this.apis.runtimeId && typeof sender.tab === 'object' && sender.tab !== null
      && typeof sender.url === 'string' && sender.url.startsWith(`${this.apis.popupUrl}?`);
  }

  /**
   * The gate of the extension window: exactly `popup.html?tab=<target>&t=<token>` as opened, the top frame of the
   * tab of the window that was created for it, before the expectation expired, and a `view` only of the target tab.
   * Every admitted request keeps the expectation alive for `WINDOW_IDLE_MS`.
   */
  async admit(sender: Sender, request: Request): Promise<boolean> {
    const e = this.expectation;
    if (e === null || !this.mayBeWindow(sender) || (sender.frameId !== undefined && sender.frameId !== 0)
      || sender.url !== `${this.apis.popupUrl}?tab=${e.targetTabId}&t=${e.token}`) {
      return false;
    }
    if (this.apis.now() > e.expires) {
      if (this.expectation === e) {
        this.expectation = null;
      }
      return false;
    }
    const w = await e.window;
    if (w === null || this.expectation !== e || sender.tab?.id !== w.popupTabId
      || (sender.tab.windowId !== undefined && sender.tab.windowId !== w.windowId)) {
      return false;
    }
    if (request.type === 'view' && request.tabId !== e.targetTabId) {
      return false;
    }
    e.expires = this.apis.now() + WINDOW_IDLE_MS;
    return true;
  }
}
