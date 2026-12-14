/**
 * The side panel (Chrome `side_panel`, Firefox `sidebar_action`): the popup's UI in a larger window that stays open.
 * What differs from the toolbar popup is only which tab it shows and when that changes; everything else (the view,
 * the clicks, the background's checks) is the popup's.
 *
 * The browser's `activeTab` grant comes from the user invoking the extension on a tab (the toolbar button, its
 * keyboard shortcut, a context menu item), never from opening or clicking in the side panel. A panel that stays
 * open across tab switches therefore reaches a tab only if the user invoked Hatchlock on it (the grant lasts until
 * that tab loads a page of another site, in Firefox until it loads any other document) or granted the optional
 * host permissions of the inline menu. Otherwise the browser withholds the tab's URL and the background answers
 * `no-grant` without probing the page or sending its address to the app; the panel says how to grant it. Under the
 * host permissions the panel asks first (`ask`, *Show logins for <host>*; background/panel.ts), so it does not probe
 * every page the user visits or send every origin to the app.
 */

/** A random name for this panel (16 bytes, base64url): keeps the views of panels in different windows apart. */
export function panelToken(random: Pick<Crypto, 'getRandomValues'>): string {
  const bytes = random.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The parts of `tabs` the panel watches. */
export interface TabEvents {
  readonly onActivated: { addListener(fn: (info: { tabId: number; windowId: number }) => void): void };
  readonly onUpdated: { addListener(fn: (tabId: number, change: { status?: string | undefined }) => void): void };
  readonly onReplaced?: { addListener(fn: (added: number, removed: number) => void): void } | undefined;
}

/**
 * Follows the active tab of the panel's window: `show(tabId)` when another tab becomes active or the shown tab has
 * loaded a page, `show(null)` as soon as the shown tab starts loading another one (what was shown for the earlier
 * page goes at once, before the new page can be read). Tabs of other windows are ignored.
 */
export function watchActiveTab(tabs: TabEvents, windowId: number, initial: number | null,
  show: (tabId: number | null) => void): void {
  let shown = initial;
  tabs.onActivated.addListener((info) => {
    if (info.windowId !== windowId) {
      return;
    }
    shown = info.tabId;
    show(info.tabId);
  });
  tabs.onUpdated.addListener((tabId, change) => {
    if (tabId !== shown) {
      return;
    }
    if (change.status === 'loading') {
      show(null);
    } else if (change.status === 'complete') {
      show(tabId);
    }
  });
  // Chrome swaps in a prerendered page as a new tab id
  tabs.onReplaced?.addListener((added, removed) => {
    if (removed === shown) {
      shown = added;
      show(added);
    }
  });
}

/** The APIs that open the side panel: Chrome's `sidePanel`, Firefox's `sidebarAction`. */
export interface PanelApis {
  readonly sidePanel?: { open?(options: { windowId: number }): Promise<void> } | undefined;
  readonly sidebarAction?: { open?(): Promise<void> } | undefined;
}

/**
 * *Open in side panel* of the toolbar popup, where the browser has the API: the call is made at once in the click's
 * handler (both browsers accept it only during a user action), then the popup closes. The popup's click granted
 * `activeTab` for its tab; `handoff` tells the background, before the panel exists, that the panel may show the
 * page the popup shows without asking first (background/panel.ts).
 */
export function panelOpener(target: 'chrome' | 'firefox', api: PanelApis, windowId: number | undefined,
  handoff: () => void, close: () => void): (() => void) | undefined {
  if (target === 'chrome') {
    const sidePanel = api.sidePanel;
    if (typeof sidePanel?.open !== 'function' || windowId === undefined) {
      return undefined;
    }
    return () => {
      handoff();
      sidePanel.open!({ windowId }).then(close, () => undefined);
    };
  }
  const sidebar = api.sidebarAction;
  if (typeof sidebar?.open !== 'function') {
    return undefined;
  }
  return () => {
    handoff();
    sidebar.open!().then(close, () => undefined);
  };
}
