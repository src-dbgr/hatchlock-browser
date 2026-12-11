/**
 * The background's side of the inline menu (concept 7.4):
 *
 * - **Registration:** the content script `inline.js` is registered (top frame, `document_idle`) only while the menu
 *   is on in the settings and the optional permission to access websites is granted, and unregistered as soon as
 *   either is not the case (setting turned off, permission removed in the browser's extension settings).
 *   After every sync it writes whether the menu is in effect to `storage.local` (`INLINE_ACTIVE_KEY`): the content
 *   scripts in pages already open remove their button when that turns false.
 * - **Opening:** the content script's one request, `inline-open`, carries nothing and is accepted only from our
 *   content script in the top frame of the active tab whose current URL has the sender's origin, rate limited per
 *   tab and overall. It opens the toolbar popup where the browser allows it (`action.openPopup`), else a small
 *   extension window with the popup page for that tab, placed by the background over the browser window (never at
 *   a place the page chose). The fill then happens there, through the popup's path with all its checks; the
 *   content script never gets anything but the answer whether something opened.
 * - **The window's sender gate:** an extension window has a tab, so the toolbar popup's gate (no tab) does not
 *   apply. The window's page is accepted only with the exact URL the background opened it with (a fresh random
 *   token and the target tab id), from exactly the tab of the window it created, while that window is open, and its
 *   `view` only for the target tab. One window per target tab: opening again for the same tab replaces its window,
 *   windows for other tabs stay. The expectations are kept in `storage.session` where the browser has it (Chrome:
 *   readable only by the extension's own pages and background), so a restarted service worker still knows an open
 *   window; elsewhere in memory.
 */

import type { InlineOpenAnswer, InlineOpenRequest, Request } from '../shared/messages';
import { pageOf } from '../shared/origin';
import { INLINE_ACTIVE_KEY, INLINE_MENU_ORIGINS, inlineMenuActive, type PermissionsApi, type Settings }
  from '../shared/settings';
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
    private readonly settings: () => Promise<Settings>,
    private readonly local?: { set(items: Record<string, unknown>): Promise<void> }) {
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
    await this.local?.set({ [INLINE_ACTIVE_KEY]: want });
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

export interface BrowserWindow {
  readonly id?: number | undefined;
  readonly left?: number | undefined;
  readonly top?: number | undefined;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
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

/** The part of `storage.session` the expectations use. */
export interface SessionArea {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

export interface InlineApis {
  readonly runtimeId: string;
  /** `runtime.getURL('popup.html')`. */
  readonly popupUrl: string;
  readonly tabs: { get(tabId: number): Promise<InlineTab> };
  /** `action.openPopup`, where the browser has it (Chrome 127 and later; Firefox only within a user action). */
  readonly openPopup?: ((options: { windowId: number }) => Promise<void>) | undefined;
  readonly windows: {
    get(windowId: number): Promise<BrowserWindow>;
    create(options: WindowCreate): Promise<BrowserWindow | undefined>;
    remove(windowId: number): Promise<void>;
  };
  readonly permissions: Pick<PermissionsApi, 'contains'>;
  readonly settings: () => Promise<Settings>;
  readonly now: () => number;
  /** A fresh random token (128 bits, URL-safe). */
  readonly token: () => string;
  /** `storage.session`, where the browser keeps it from content scripts; absent: in memory only. */
  readonly session?: SessionArea | undefined;
}

/** The extension window's size (the popup page's layout is 320 to 400 pixels wide). */
export const WINDOW_WIDTH = 380;
export const WINDOW_HEIGHT = 560;
/** The window's distance from the top of the browser window: below its toolbars. */
export const WINDOW_OFFSET_TOP = 80;
/** Rate limits of `inline-open`: per tab, and for all tabs together. */
export const OPEN_MIN_INTERVAL_MS = 1000;
export const OPEN_MAX_PER_TAB_PER_MINUTE = 6;
export const OPEN_MAX_PER_MINUTE = 15;
/** The window's page must make its first request within this time, and may then be idle at most `IDLE_MS`. */
export const CLAIM_MS = 30_000;
export const WINDOW_IDLE_MS = 10 * 60_000;
/** At most this many extension windows (one per target tab); the oldest is closed for a new one. */
export const MAX_WINDOWS = 4;

/** Extended expiry times are written to `storage.session` at most this often. */
export const PERSIST_EVERY_MS = 60_000;

/** The key in `storage.session`. */
const SESSION_KEY = 'inlineWindows';

interface Opened {
  readonly windowId: number;
  readonly popupTabId: number;
}

interface Expectation {
  readonly token: string;
  readonly targetTabId: number;
  /** The window and its one tab, once `windows.create` answered; null if it failed. */
  readonly window: Promise<Opened | null>;
  expires: number;
}

/** A token as `token()` makes it: URL-safe base64 of 16 bytes or more. */
const TOKEN = /^[A-Za-z0-9_-]{22,64}$/;

const isId = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;

/**
 * The content script's sender, as far as it can be judged without asking: our extension, the top frame (frameId
 * 0) of a tab, a http(s) page, and where the browser reports the document's origin (`sender.origin`, Chrome) that
 * origin. Never an extension page (an extension window also has a tab and frameId 0, but no http(s) URL).
 */
export function isFromInlineScript(sender: Sender, runtimeId: string): boolean {
  const tab = sender.tab;
  if (sender.id !== runtimeId || sender.frameId !== 0 || typeof tab !== 'object' || tab === null || !isId(tab.id)) {
    return false;
  }
  const page = pageOf(sender.url);
  return page !== null && (sender.origin === undefined || sender.origin === page.origin);
}

export class InlineOpener {
  private recent: { readonly at: number; readonly tabId: number }[] = [];
  private readonly expectations = new Map<string, Expectation>();
  private restored: Promise<void> | null = null;
  private persistedAt = Number.NEGATIVE_INFINITY;

  constructor(private readonly apis: InlineApis) {
  }

  /**
   * Opens the extension's UI for the sender's tab, or does nothing: when the menu is not in effect, the tab's
   * current URL does not have the sender's origin (the tab navigated, or the message did not come from its top
   * document), the tab is not the active one of its window, or a rate limit is reached.
   */
  async open(sender: Sender, request: InlineOpenRequest): Promise<InlineOpenAnswer> {
    const none: InlineOpenAnswer = { opened: null };
    if (request.type !== 'inline-open' || !isFromInlineScript(sender, this.apis.runtimeId)) {
      return none;
    }
    const tabId = sender.tab?.id ?? -1;
    if (!this.allowed(tabId)) {
      return none;
    }
    if (!(await inlineMenuActive(await this.apis.settings(), this.apis.permissions))) {
      return none;
    }
    let tab: InlineTab;
    try {
      tab = await this.apis.tabs.get(tabId);
    } catch {
      return none;
    }
    const origin = pageOf(sender.url)?.origin;
    if (!tab.active || tab.id !== tabId || origin === undefined || pageOf(tab.url)?.origin !== origin
      || !isId(tab.windowId)) {
      return none;
    }
    const windowId = tab.windowId;
    if (this.apis.openPopup !== undefined) {
      try {
        await this.apis.openPopup({ windowId });
        return { opened: 'popup' };
      } catch {
        // not allowed here (Firefox outside a user action, no focused window …): the window instead
      }
    }
    return (await this.openWindow(tabId, windowId)) ? { opened: 'window' } : none;
  }

  /** At most one request a second and `OPEN_MAX_PER_TAB_PER_MINUTE` a minute per tab, `OPEN_MAX_PER_MINUTE` overall. */
  private allowed(tabId: number): boolean {
    const now = this.apis.now();
    this.recent = this.recent.filter((r) => now - r.at < 60_000);
    const mine = this.recent.filter((r) => r.tabId === tabId);
    const last = mine[mine.length - 1];
    if ((last !== undefined && now - last.at < OPEN_MIN_INTERVAL_MS) || mine.length >= OPEN_MAX_PER_TAB_PER_MINUTE
      || this.recent.length >= OPEN_MAX_PER_MINUTE) {
      return false;
    }
    this.recent.push({ at: now, tabId });
    return true;
  }

  /** Over the browser window the tab is in: centred, below its toolbars; null if that window cannot be read. */
  private async position(windowId: number): Promise<{ left: number; top: number } | null> {
    try {
      const w = await this.apis.windows.get(windowId);
      if (!Number.isSafeInteger(w.left) || !Number.isSafeInteger(w.top) || !Number.isSafeInteger(w.width)) {
        return null;
      }
      const left = (w.left as number) + Math.max(0, Math.round(((w.width as number) - WINDOW_WIDTH) / 2));
      return { left, top: (w.top as number) + WINDOW_OFFSET_TOP };
    } catch {
      return null;
    }
  }

  /** The extension window for one tab; an earlier one for the same tab is closed. */
  private async openWindow(targetTabId: number, browserWindowId: number): Promise<boolean> {
    await this.restore();
    for (const e of [...this.expectations.values()]) {
      if (e.targetTabId === targetTabId) {
        this.close(e);
      }
    }
    while (this.expectations.size >= MAX_WINDOWS) {
      const oldest = this.expectations.values().next().value;
      if (oldest === undefined) {
        break;
      }
      this.close(oldest);
    }
    const token = this.apis.token();
    if (!TOKEN.test(token) || this.expectations.has(token)) {
      return false;
    }
    const url = `${this.apis.popupUrl}?tab=${targetTabId}&t=${token}`;
    const base: WindowCreate = { url, type: 'popup', width: WINDOW_WIDTH, height: WINDOW_HEIGHT, focused: true };
    const create = async (): Promise<Opened | null> => {
      const at = await this.position(browserWindowId);
      let created: BrowserWindow | undefined;
      try {
        created = await this.apis.windows.create(at === null ? base : { ...base, ...at });
      } catch {
        // a position the browser refuses (off screen): wherever it puts the window
        created = at === null ? undefined : await this.apis.windows.create(base).catch(() => undefined);
      }
      const popupTabId = created?.tabs?.length === 1 ? created.tabs[0]?.id : undefined;
      return isId(created?.id) && isId(popupTabId) ? { windowId: created.id, popupTabId } : null;
    };
    // the expectation exists before the window does: its page may send before windows.create answers
    const expectation: Expectation = { token, targetTabId, window: create(), expires: this.apis.now() + CLAIM_MS };
    this.expectations.set(token, expectation);
    const opened = await expectation.window;
    if (opened === null) {
      this.expectations.delete(token);
    }
    await this.persist();
    return opened !== null;
  }

  private close(e: Expectation): void {
    this.expectations.delete(e.token);
    void e.window.then((w) => (w === null ? undefined : this.apis.windows.remove(w.windowId))).catch(() => undefined);
  }

  /** `windows.onRemoved`: the window's expectation ends with it. */
  async windowClosed(windowId: number): Promise<void> {
    await this.restore();
    for (const e of [...this.expectations.values()]) {
      if ((await e.window)?.windowId === windowId) {
        this.expectations.delete(e.token);
      }
    }
    await this.persist();
  }

  /** Writes the opened windows' expectations to `storage.session` (where there is one). */
  private async persist(): Promise<void> {
    const session = this.apis.session;
    this.persistedAt = this.apis.now();
    if (session === undefined) {
      return;
    }
    const list: unknown[] = [];
    for (const e of this.expectations.values()) {
      const w = await e.window;
      if (w !== null) {
        list.push({ token: e.token, targetTabId: e.targetTabId, windowId: w.windowId, popupTabId: w.popupTabId,
          expires: e.expires });
      }
    }
    await session.set({ [SESSION_KEY]: list }).catch(() => undefined);
  }

  /** Once per background start: the expectations a previous run kept in `storage.session`. */
  private restore(): Promise<void> {
    this.restored ??= (async () => {
      const session = this.apis.session;
      if (session === undefined) {
        return;
      }
      let stored: unknown;
      try {
        stored = (await session.get(SESSION_KEY))[SESSION_KEY];
      } catch {
        return;
      }
      if (!Array.isArray(stored)) {
        return;
      }
      for (const item of stored.slice(0, MAX_WINDOWS) as unknown[]) {
        const e = item as Record<string, unknown> | null;
        if (e === null || typeof e !== 'object' || typeof e.token !== 'string' || !TOKEN.test(e.token)
          || !isId(e.targetTabId) || !isId(e.windowId) || !isId(e.popupTabId) || typeof e.expires !== 'number'
          || this.expectations.has(e.token)) {
          continue;
        }
        this.expectations.set(e.token, { token: e.token, targetTabId: e.targetTabId, expires: e.expires,
          window: Promise.resolve({ windowId: e.windowId, popupTabId: e.popupTabId }) });
      }
    })();
    return this.restored;
  }

  /** The keys of the windows that are open now (`admit`'s answers), for dropping the state of closed ones. */
  windowKeys(): Set<string> {
    return new Set([...this.expectations.keys()].map((t) => `window:${t}`));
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
   * Every admitted request keeps the expectation alive for `WINDOW_IDLE_MS`. Resolves to the window's own key (its
   * controller state is kept apart from the toolbar popup's and other windows'), or null.
   */
  async admit(sender: Sender, request: Request): Promise<string | null> {
    if (!this.mayBeWindow(sender) || (sender.frameId !== undefined && sender.frameId !== 0)) {
      return null;
    }
    await this.restore();
    let query: URLSearchParams;
    try {
      query = new URL(sender.url ?? '').searchParams;
    } catch {
      return null;
    }
    const e = this.expectations.get(query.get('t') ?? '');
    if (e === undefined || sender.url !== `${this.apis.popupUrl}?tab=${e.targetTabId}&t=${e.token}`) {
      return null;
    }
    if (this.apis.now() > e.expires) {
      // refused, and forgotten; the window itself is left to the user (it may be one restored after a restart of
      // the background, which must not close a window the user still has open)
      this.expectations.delete(e.token);
      await this.persist();
      return null;
    }
    const w = await e.window;
    if (w === null || this.expectations.get(e.token) !== e || sender.tab?.id !== w.popupTabId
      || (sender.tab.windowId !== undefined && sender.tab.windowId !== w.windowId)) {
      return null;
    }
    if (request.type === 'view' && request.tabId !== e.targetTabId) {
      return null;
    }
    e.expires = this.apis.now() + WINDOW_IDLE_MS;
    // the extended time is written through to storage.session (at most once a minute), so a restarted background
    // does not refuse a window that is in use
    if (this.apis.now() - this.persistedAt >= PERSIST_EVERY_MS) {
      await this.persist();
    }
    return `window:${e.token}`;
  }
}
