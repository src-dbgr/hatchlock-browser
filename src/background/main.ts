/**
 * The background (service worker in Chrome, event page in Firefox): wires the browser's APIs to the bridge and the
 * controller. It answers only the extension's own popup and side panels and the options page's *Disconnect*, and,
 * while the user has the inline menu on, that menu's one request (`inline-open`, from its content script) and the
 * extension window it opens: no `externally_connectable`, no message from a web page, no `postMessage` listener (concept 7.1,
 * 7.4). It logs nothing.
 */

import { Bridge } from '../bridge/bridge';
import { browserPairingStore } from '../bridge/pairing-store';
import type { NativePort } from '../bridge/relay';
import { NATIVE_HOST, TARGET, extensionApi } from '../shared/env';
import { browserName, callerOf } from '../shared/origin';
import { SETTINGS_KEY, loadSettings } from '../shared/settings';
import { Controller } from './controller';
import { RecentFills } from './recent';
import { InlineOpener, InlineRegistration, isFromInlineScript, type InlineApis } from './inline';
import { PanelGate, route } from './panel';
import { injector, listen, perUi, type Scripting } from './wiring';

const api = extensionApi();

/** Ports to the relay close after this long without a popup request, so idle relays do not keep running. */
const IDLE_MS = 10 * 60 * 1000;

function connectNative(): NativePort {
  const port = api.runtime.connectNative(NATIVE_HOST);
  return {
    send: (message) => port.postMessage(message),
    close: () => port.disconnect(),
    onMessage: (listener) => port.onMessage.addListener((message: unknown) => listener(message)),
    onDisconnect: (listener) => port.onDisconnect.addListener((p: chrome.runtime.Port & { error?: { message?: string } }) => {
      listener(api.runtime.lastError?.message ?? p.error?.message ?? null);
    }),
  };
}

const brands = (navigator as Navigator & { userAgentData?: { brands?: { brand: string }[] } }).userAgentData?.brands
  ?.map((b) => b.brand) ?? [];
const brave = 'brave' in navigator;

const bridge = new Bridge({
  connect: connectNative,
  caller: callerOf(api.runtime.id, TARGET),
  store: browserPairingStore(indexedDB, api.storage.local),
});
const inject = injector(api.scripting as unknown as Scripting, TARGET);
const name = browserName(TARGET, brands, brave);
// the logins just filled, per tab, in memory only: shared by every UI, so the popup or the inline menu's window
// that opens on the code page offers the code of the login another one filled
const recent = new RecentFills();
api.tabs.onRemoved.addListener((tabId) => {
  recent.forget(tabId);
});
api.tabs.onUpdated.addListener((tabId, change) => {
  // without the tabs permission the new address is not always given: the tab is asked; unreadable ends the memory
  if (change.url !== undefined || change.status === 'loading') {
    void recent.navigated(tabId, change.url, async () => (await api.tabs.get(tabId)).url);
  }
});
// one controller per UI (toolbar popup, options page, each extension window): a Fill acts on the tab that UI viewed
// tabs.create needs no permission: only *Open <host> in a new tab* uses it, for a login frame of another site
const controllers = perUi(() => new Controller(bridge, { get: (tabId) => api.tabs.get(tabId),
  create: (properties) => api.tabs.create({ ...properties }) }, inject, name,
  () => loadSettings(api.storage.local), recent));

// ------------------------------------------------------------------ the inline menu (concept 7.4)

const settings = () => loadSettings(api.storage.local);
const registration = new InlineRegistration(api.scripting, api.permissions, settings, api.storage.local);
const sync = (): void => {
  void registration.sync();
};
api.runtime.onStartup.addListener(sync);
api.runtime.onInstalled.addListener(sync);
api.permissions.onAdded.addListener(sync);
api.permissions.onRemoved.addListener(sync);
api.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && SETTINGS_KEY in changes) {
    sync();
  }
});
sync();

const action = api.action as typeof api.action & { openPopup?: (options?: { windowId?: number }) => Promise<void> };
const apis: InlineApis = {
  runtimeId: api.runtime.id,
  popupUrl: api.runtime.getURL('popup.html'),
  tabs: { get: (tabId) => api.tabs.get(tabId) },
  openPopup: typeof action.openPopup === 'function'
    ? async (options) => {
      await action.openPopup?.call(action, options);
    }
    : undefined,
  windows: {
    get: (windowId) => api.windows.get(windowId),
    create: (options) => api.windows.create(options),
    remove: (windowId) => api.windows.remove(windowId),
  },
  permissions: api.permissions,
  settings,
  now: () => Date.now(),
  // Chrome: storage.session is for the extension's own pages and background only (made explicit here); Firefox
  // keeps the expectations in memory (a restarted event page forgets an open window, which then must be reopened)
  session: TARGET === 'chrome' ? api.storage.session : undefined,
  token: () => {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  },
};
const opener = new InlineOpener(apis);
if (TARGET === 'chrome') {
  void api.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => undefined);
}
// the side panels' first step for a page: show at once under a user action's grant, ask first under host permissions
const gate = new PanelGate({
  tabs: { get: (tabId) => api.tabs.get(tabId) },
  hostAccess: (origin) => api.permissions.contains({ origins: [`${origin}/*`] }),
  now: () => Date.now(),
});
api.windows.onRemoved.addListener((windowId) => {
  controllers.windowClosed(windowId);
  void opener.windowClosed(windowId).then(() => {
    controllers.prune(opener.windowKeys());
  });
});

let idle: ReturnType<typeof setTimeout> | undefined;

listen(api.runtime, (request, ui, windowId) => {
  clearTimeout(idle);
  return route(request, ui, controllers.get(ui, windowId), gate);
}, () => {
  idle = setTimeout(() => {
    bridge.closeAll();
  }, IDLE_MS);
}, {
  isFromPage: (sender) => isFromInlineScript(sender, api.runtime.id),
  open: (sender, request) => opener.open(sender, request),
  mayBeWindow: (sender) => opener.mayBeWindow(sender),
  admit: (sender, request) => opener.admit(sender, request),
});
